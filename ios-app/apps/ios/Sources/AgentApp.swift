import SafariServices
import SwiftUI
import WebKit

@main
struct AgentApp: App {
    var body: some Scene {
        WindowGroup {
            PortalView()
        }
    }
}

private struct PortalView: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> PortalController {
        PortalController()
    }

    func updateUIViewController(_ controller: PortalController, context: Context) {}
}

private final class PortalController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    private static let portalURL: URL = {
        guard let host = Bundle.main.object(forInfoDictionaryKey: "FairyPortalHost") as? String,
              let url = URL(string: "https://\(host)/") else {
            preconditionFailure("Missing FairyPortalHost in the app configuration")
        }
        return url
    }()
    private static let accessHost = Bundle.main.object(forInfoDictionaryKey: "FairyAccessHost") as? String
    private var needsBrowser = false
    private var didOpenBrowser = false

    private lazy var browser: WKWebView = {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.allowsInlineMediaPlayback = true
        let browser = WKWebView(frame: .zero, configuration: configuration)
        browser.navigationDelegate = self
        browser.uiDelegate = self
        browser.allowsBackForwardNavigationGestures = true
        return browser
    }()

    private lazy var openButton: UIButton = {
        var configuration = UIButton.Configuration.filled()
        configuration.title = NSLocalizedString("Open Fairy", comment: "Button that opens the Fairy portal in the system browser")
        configuration.image = UIImage(systemName: "safari")
        configuration.imagePadding = 8
        return UIButton(configuration: configuration, primaryAction: UIAction { [weak self] _ in
            self?.openSystemBrowser()
        })
    }()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        browser.translatesAutoresizingMaskIntoConstraints = false
        openButton.translatesAutoresizingMaskIntoConstraints = false
        openButton.isHidden = true
        view.addSubview(browser)
        view.addSubview(openButton)
        NSLayoutConstraint.activate([
            browser.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            browser.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
            browser.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            browser.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            openButton.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            openButton.centerYAnchor.constraint(equalTo: view.centerYAnchor)
        ])
        browser.load(URLRequest(url: Self.portalURL))
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        openBrowserIfNeeded()
    }

    private func openBrowserIfNeeded() {
        if needsBrowser && !didOpenBrowser {
            openSystemBrowser()
        }
    }

    private func openSystemBrowser() {
        guard viewIfLoaded?.window != nil, presentedViewController == nil else { return }
        didOpenBrowser = true
        // Cloudflare's session cookies stay with this system browser. Run the
        // Portal here after authentication so the same session serves requests.
        let safari = SFSafariViewController(url: Self.portalURL)
        safari.modalPresentationStyle = .fullScreen
        present(safari, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard navigationAction.targetFrame?.isMainFrame == true,
              let url = navigationAction.request.url,
              url.scheme == "https", url.host == Self.accessHost else {
            decisionHandler(.allow)
            return
        }

        needsBrowser = true
        browser.isHidden = true
        openButton.isHidden = false
        decisionHandler(.cancel)
        openBrowserIfNeeded()
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if navigationAction.targetFrame == nil,
           let scheme = navigationAction.request.url?.scheme,
           scheme == "https" || scheme == "http" {
            webView.load(navigationAction.request)
        }
        return nil
    }
}
