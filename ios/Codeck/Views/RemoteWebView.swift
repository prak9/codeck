import SwiftUI
import UIKit
import WebKit

struct RemoteWebView: UIViewRepresentable {
    let url: URL
    let token: String
    let cookies: [HTTPCookie]
    let appearance: AppAppearance
    let reloadNonce: UUID
    let tlsDelegate: CodeckTLSDelegate
    let onLoadingChange: (Bool) -> Void
    let onErrorChange: (String?) -> Void
    var onUntrustedCertificate: ((ServerCertificateInfo) -> Void)? = nil

    func makeCoordinator() -> Coordinator {
        Coordinator(
            tlsDelegate: tlsDelegate,
            baseHost: url.host?.lowercased(),
            onLoadingChange: onLoadingChange,
            onErrorChange: onErrorChange,
            onUntrustedCertificate: onUntrustedCertificate
        )
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = makeConfiguration()
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.isOpaque = false
        applyBackground(to: webView)

        context.coordinator.lastNonce = reloadNonce
        context.coordinator.lastToken = token
        context.coordinator.lastAppearance = appearance
        context.coordinator.baseHost = url.host?.lowercased()
        loadWithCookies(webView: webView, url: url, cookies: cookies)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.baseHost = url.host?.lowercased()
        applyBackground(to: webView)

        let needsReload = (context.coordinator.lastNonce != reloadNonce)
            || (context.coordinator.lastToken != token)
            || (context.coordinator.lastAppearance != appearance)

        guard needsReload else { return }
        context.coordinator.lastNonce = reloadNonce
        context.coordinator.lastToken = token
        context.coordinator.lastAppearance = appearance

        // Refresh injected scripts so token & theme always match the active server
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        addInjectionScripts(to: controller)
        loadWithCookies(webView: webView, url: url, cookies: cookies)
    }

    private func makeConfiguration() -> WKWebViewConfiguration {
        let controller = WKUserContentController()
        addInjectionScripts(to: controller)

        let config = WKWebViewConfiguration()
        config.userContentController = controller
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.websiteDataStore = .default()
        return config
    }

    private func addInjectionScripts(to controller: WKUserContentController) {
        var lines: [String] = []
        if let jsonData = try? JSONEncoder().encode(token),
           let escaped = String(data: jsonData, encoding: .utf8) {
            lines.append("try { localStorage.setItem('codeck-token', \(escaped)); } catch {}")
        }
        switch appearance {
        case .dark:
            lines.append("try { localStorage.setItem('codeck-remote-theme', 'dark'); } catch {}")
        case .light:
            lines.append("try { localStorage.setItem('codeck-remote-theme', 'light'); } catch {}")
        case .system:
            break
        }
        guard !lines.isEmpty else { return }
        let script = WKUserScript(
            source: lines.joined(separator: "\n"),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        )
        controller.addUserScript(script)
    }

    private func applyBackground(to webView: WKWebView) {
        let isDark: Bool
        switch appearance {
        case .dark: isDark = true
        case .light: isDark = false
        case .system:
            isDark = webView.traitCollection.userInterfaceStyle == .dark
        }
        let bg = isDark
            ? UIColor(red: 0.082, green: 0.082, blue: 0.090, alpha: 1.0)
            : UIColor.white
        webView.backgroundColor = bg
        webView.scrollView.backgroundColor = bg
    }

    private func loadWithCookies(webView: WKWebView, url: URL, cookies: [HTTPCookie]) {
        let store = webView.configuration.websiteDataStore.httpCookieStore
        let group = DispatchGroup()
        for cookie in cookies {
            group.enter()
            store.setCookie(cookie) { group.leave() }
        }
        group.notify(queue: .main) {
            var req = URLRequest(url: url)
            req.cachePolicy = .reloadIgnoringLocalCacheData
            webView.load(req)
        }
    }

    // MARK: - Coordinator (TLS Pinning, Native JS Alerts/Confirms, External Links, Crash Recovery)

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        let tlsDelegate: CodeckTLSDelegate
        var baseHost: String?
        var lastNonce: UUID?
        var lastToken: String?
        var lastAppearance: AppAppearance?
        let onLoadingChange: (Bool) -> Void
        let onErrorChange: (String?) -> Void
        let onUntrustedCertificate: ((ServerCertificateInfo) -> Void)?

        init(
            tlsDelegate: CodeckTLSDelegate,
            baseHost: String?,
            onLoadingChange: @escaping (Bool) -> Void,
            onErrorChange: @escaping (String?) -> Void,
            onUntrustedCertificate: ((ServerCertificateInfo) -> Void)?
        ) {
            self.tlsDelegate = tlsDelegate
            self.baseHost = baseHost
            self.onLoadingChange = onLoadingChange
            self.onErrorChange = onErrorChange
            self.onUntrustedCertificate = onUntrustedCertificate
        }

        // MARK: TLS Pinning & Unknown Certificate Handling for self-signed / intranet Codeck certs

        func webView(
            _ webView: WKWebView,
            didReceive challenge: URLAuthenticationChallenge,
            completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
        ) {
            guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
                  let trust = challenge.protectionSpace.serverTrust else {
                completionHandler(.performDefaultHandling, nil)
                return
            }
            let host = challenge.protectionSpace.host
            if tlsDelegate.shouldTrust(trust: trust, host: host) {
                completionHandler(.useCredential, URLCredential(trust: trust))
                return
            }
            var error: CFError?
            if SecTrustEvaluateWithError(trust, &error) {
                completionHandler(.performDefaultHandling, nil)
                return
            }
            if let certInfo = CodeckTLSDelegate.certInfo(for: trust, host: host) {
                DispatchQueue.main.async {
                    self.onUntrustedCertificate?(certInfo)
                }
            }
            completionHandler(.cancelAuthenticationChallenge, nil)
        }

        // MARK: Navigation & Loading State

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            DispatchQueue.main.async {
                self.onLoadingChange(true)
                self.onErrorChange(nil)
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            DispatchQueue.main.async {
                self.onLoadingChange(false)
                self.onErrorChange(nil)
            }
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            let ns = error as NSError
            if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
            DispatchQueue.main.async {
                self.onLoadingChange(false)
                self.onErrorChange(error.localizedDescription)
            }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            let ns = error as NSError
            if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
            DispatchQueue.main.async {
                self.onLoadingChange(false)
                self.onErrorChange(error.localizedDescription)
            }
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            webView.reload()
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let targetURL = navigationAction.request.url else {
                decisionHandler(.allow)
                return
            }
            if navigationAction.navigationType == .linkActivated,
               let scheme = targetURL.scheme?.lowercased(),
               (scheme == "http" || scheme == "https"),
               let targetHost = targetURL.host?.lowercased(),
               let baseHost,
               targetHost != baseHost {
                UIApplication.shared.open(targetURL)
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        // MARK: WKUIDelegate (window.open, alert, confirm, prompt, mic permissions)

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if let url = navigationAction.request.url {
                if let host = url.host?.lowercased(), let baseHost, host == baseHost {
                    webView.load(navigationAction.request)
                } else {
                    UIApplication.shared.open(url)
                }
            }
            return nil
        }

        func webView(
            _ webView: WKWebView,
            requestMediaCapturePermissionFor origin: WKSecurityOrigin,
            initiatedByFrame frame: WKFrameInfo,
            type: WKMediaCaptureType,
            decisionHandler: @escaping (WKPermissionDecision) -> Void
        ) {
            if let baseHost, origin.host.lowercased() == baseHost {
                decisionHandler(.grant)
            } else {
                decisionHandler(.prompt)
            }
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptAlertPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping () -> Void
        ) {
            let alert = UIAlertController(title: "Codeck", message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler() })
            present(alert) { completionHandler() }
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptConfirmPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping (Bool) -> Void
        ) {
            let alert = UIAlertController(title: "Codeck", message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
            alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
            present(alert) { completionHandler(false) }
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptTextInputPanelWithPrompt prompt: String,
            defaultText: String?,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping (String?) -> Void
        ) {
            let alert = UIAlertController(title: "Codeck", message: prompt, preferredStyle: .alert)
            alert.addTextField { $0.text = defaultText }
            alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(nil) })
            alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in
                completionHandler(alert.textFields?.first?.text)
            })
            present(alert) { completionHandler(nil) }
        }

        private func present(_ alert: UIAlertController, fallback: () -> Void) {
            guard let scene = UIApplication.shared.connectedScenes.first(where: { $0.activationState == .foregroundActive }) as? UIWindowScene,
                  let root = scene.windows.first(where: { $0.isKeyWindow })?.rootViewController else {
                fallback()
                return
            }
            var top = root
            while let presented = top.presentedViewController { top = presented }
            top.present(alert, animated: true)
        }
    }
}
