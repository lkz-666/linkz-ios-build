import UIKit
import WebKit

/// LinkZ 壳应用主控制器：内嵌 WKWebView 加载线上机会成本测算站。
/// 设计要点：
/// - sharecode 写死在启动地址里（站点网关对不带分享码的请求返回 403）
/// - 支持下拉刷新、分享、失败重试、外部链接跳系统浏览器
/// - 相机/麦克风权限文案在 Info.plist 中声明（拍照识别 + 语音记账需要）
final class WebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {

    // MARK: - 配置
    private static let startURL = URL(string: "https://linkz-opportunity-cost.app.workbuddy.host/?sharecode=JEQBDKZYBE")!

    // MARK: - UI
    private var webView: WKWebView!
    private let progressView = UIProgressView(progressViewStyle: .bar)
    private let loadingView = UIActivityIndicatorView(style: .large)
    private let errorView = UIView()
    private let refreshControl = UIRefreshControl()

    // MARK: - 生命周期
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0.039, green: 0.071, blue: 0.125, alpha: 1)
        setupWebView()
        setupProgress()
        setupLoading()
        setupErrorView()
        loadStart()
    }

    private func setupWebView() {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        // 允许页面里的 getUserMedia（语音记账）在用户授权后直接取到麦克风
        config.mediaTypesRequiringUserActionForPlayback = []

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.scrollView.refreshControl = refreshControl
        webView.scrollView.contentInsetAdjustmentBehavior = .always
        refreshControl.addTarget(self, action: #selector(handleRefresh), for: .valueChanged)
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)
        webView.addObserver(self, forKeyPath: "estimatedProgress", options: [.new], context: nil)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor)
        ])
    }

    private func setupProgress() {
        progressView.translatesAutoresizingMaskIntoConstraints = false
        progressView.progressTintColor = UIColor(red: 0.30, green: 0.83, blue: 0.67, alpha: 1)
        progressView.trackTintColor = .clear
        view.addSubview(progressView)
        NSLayoutConstraint.activate([
            progressView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            progressView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            progressView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            progressView.heightAnchor.constraint(equalToConstant: 2)
        ])
    }

    private func setupLoading() {
        loadingView.color = UIColor(red: 0.30, green: 0.83, blue: 0.67, alpha: 1)
        loadingView.hidesWhenStopped = true
        loadingView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(loadingView)
        NSLayoutConstraint.activate([
            loadingView.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            loadingView.centerYAnchor.constraint(equalTo: view.centerYAnchor)
        ])
    }

    private func setupErrorView() {
        errorView.backgroundColor = view.backgroundColor
        errorView.isHidden = true
        errorView.translatesAutoresizingMaskIntoConstraints = false

        let icon = UIImageView(image: UIImage(systemName: "wifi.exclamationmark"))
        icon.tintColor = UIColor(red: 0.30, green: 0.83, blue: 0.67, alpha: 1)
        icon.contentMode = .scaleAspectFit

        let title = UILabel()
        title.text = "加载失败"
        title.textColor = .white
        title.font = .systemFont(ofSize: 17, weight: .semibold)
        title.textAlignment = .center

        let hint = UILabel()
        hint.text = "请检查网络后重试"
        hint.textColor = UIColor(white: 1, alpha: 0.55)
        hint.font = .systemFont(ofSize: 13)
        hint.textAlignment = .center

        let retry = UIButton(type: .system)
        retry.setTitle("重新加载", for: .normal)
        retry.setTitleColor(UIColor(red: 0.039, green: 0.071, blue: 0.125, alpha: 1), for: .normal)
        retry.backgroundColor = UIColor(red: 0.30, green: 0.83, blue: 0.67, alpha: 1)
        retry.titleLabel?.font = .systemFont(ofSize: 15, weight: .semibold)
        retry.layer.cornerRadius = 10
        retry.contentEdgeInsets = UIEdgeInsets(top: 9, left: 22, bottom: 9, right: 22)
        retry.addTarget(self, action: #selector(loadStart), for: .touchUpInside)

        let stack = UIStackView(arrangedSubviews: [icon, title, hint, retry])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 12
        stack.setCustomSpacing(18, after: hint)
        stack.translatesAutoresizingMaskIntoConstraints = false

        errorView.addSubview(stack)
        view.addSubview(errorView)
        NSLayoutConstraint.activate([
            errorView.topAnchor.constraint(equalTo: view.topAnchor),
            errorView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            errorView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            errorView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            icon.widthAnchor.constraint(equalToConstant: 44),
            icon.heightAnchor.constraint(equalToConstant: 44),
            stack.centerXAnchor.constraint(equalTo: errorView.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: errorView.centerYAnchor)
        ])
    }

    // MARK: - 动作
    @objc private func loadStart() {
        errorView.isHidden = true
        loadingView.startAnimating()
        webView.load(URLRequest(url: WebViewController.startURL,
                                cachePolicy: .reloadRevalidatingCacheData,
                                timeoutInterval: 30))
    }

    @objc private func handleRefresh() {
        webView.reload()
    }

    @objc func shareApp() {
        let text = "LinkZ 机会成本测算：记录每一笔消费，看清它的机会成本。\(WebViewController.startURL.absoluteString)"
        let vc = UIActivityViewController(activityItems: [text], applicationActivities: nil)
        vc.popoverPresentationController?.sourceView = view
        present(vc, animated: true)
    }

    // MARK: - WKNavigationDelegate
    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        loadingView.startAnimating()
        errorView.isHidden = true
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loadingView.stopAnimating()
        progressView.setProgress(0, animated: true)
        refreshControl.endRefreshing()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        showError()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showError()
    }

    private func showError() {
        loadingView.stopAnimating()
        refreshControl.endRefreshing()
        errorView.isHidden = false
    }

    // MARK: - WKUIDelegate（target=_blank / 新窗口链接跳系统浏览器）
    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if navigationAction.targetFrame == nil, let url = navigationAction.request.url {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
        return nil
    }

    // MARK: - 进度条
    deinit {
        webView?.removeObserver(self, forKeyPath: "estimatedProgress")
    }

    override func observeValue(forKeyPath keyPath: String?, of object: Any?,
                               change: [NSKeyValueChangeKey: Any]?,
                               context: UnsafeMutableRawPointer?) {
        if keyPath == "estimatedProgress" {
            let value = (webView.value(forKeyPath: "estimatedProgress") as? Double) ?? 0
            progressView.setProgress(Float(value), animated: true)
            progressView.isHidden = value >= 1.0
        }
    }
}
