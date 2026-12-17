import SwiftUI
import UIKit
import WebKit

struct AuthenticatedWebSheet: View {
    @EnvironmentObject private var store: CodeckStore
    @Environment(\.dismiss) private var dismiss

    let title: String
    let path: String
    @State private var cookiesReady = false
    @State private var webCookies: [HTTPCookie] = []

    var body: some View {
        NavigationStack {
            Group {
                if cookiesReady, let profile = store.profile,
                   let url = URL(string: store.api.normalizeBaseURL(profile.baseURL) + path) {
                    TrustedWebView(
                        url: url,
                        token: profile.token,
                        cookies: webCookies,
                        tlsDelegate: store.api.tlsDelegate
                    )
                    .ignoresSafeArea(edges: .bottom)
                } else {
                    VStack(spacing: 12) {
                        ProgressView()
                        Text("正在建立安全会话…")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                }
            }
            .task {
                webCookies = await store.api.fetchWebAuthCookies()
                cookiesReady = true
            }
        }
    }
}

private struct TrustedWebView: UIViewRepresentable {
    let url: URL
    let token: String
    let cookies: [HTTPCookie]
    let tlsDelegate: CodeckTLSDelegate

    func makeCoordinator() -> Coordinator {
        Coordinator(tlsDelegate: tlsDelegate)
    }

    func makeUIView(context: Context) -> WKWebView {
        let controller = WKUserContentController()
        if let jsonData = try? JSONEncoder().encode(token),
           let escaped = String(data: jsonData, encoding: .utf8) {
            let script = WKUserScript(
                source: "try { localStorage.setItem('codeck-token', \(escaped)); } catch {}",
                injectionTime: .atDocumentStart,
                forMainFrameOnly: false
            )
            controller.addUserScript(script)
        }
        let config = WKWebViewConfiguration()
        config.userContentController = controller
        config.allowsInlineMediaPlayback = true

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .systemBackground

        let group = DispatchGroup()
        for cookie in cookies {
            group.enter()
            config.websiteDataStore.httpCookieStore.setCookie(cookie) { group.leave() }
        }
        group.notify(queue: .main) {
            webView.load(URLRequest(url: url))
        }
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKNavigationDelegate {
        let tlsDelegate: CodeckTLSDelegate
        init(tlsDelegate: CodeckTLSDelegate) { self.tlsDelegate = tlsDelegate }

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
            if tlsDelegate.shouldTrust(trust: trust, host: challenge.protectionSpace.host) {
                completionHandler(.useCredential, URLCredential(trust: trust))
                return
            }
            completionHandler(.performDefaultHandling, nil)
        }
    }
}
