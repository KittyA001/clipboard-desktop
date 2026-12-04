import AppKit
import SwiftUI
import Translation

// 选区坐标统一使用 AppKit 屏幕坐标，不读取或改写系统剪贴板。
struct TranslationSelection {
    let text: String
    let bounds: CGRect
    let application: pid_t
}

// 新系统仍使用标准本地语言包，避免额外依赖 Apple Intelligence 模型。
@available(macOS 15.0, *)
func translationLanguageAvailability() -> LanguageAvailability {
    if #available(macOS 26.4, *) { return LanguageAvailability(preferredStrategy: .lowLatency) }
    return LanguageAvailability()
}

// 面板优先显示在选区上方，空间不足时下移，并限制在当前屏幕可见范围内。
func translationPanelFrame(selection: CGRect, size: CGSize, visibleFrame: CGRect) -> CGRect {
    let margin: CGFloat = 8
    let width = min(size.width, max(1, visibleFrame.width - margin * 2))
    let height = min(size.height, max(1, visibleFrame.height - margin * 2))
    let x = min(max(selection.midX - width / 2, visibleFrame.minX + margin), visibleFrame.maxX - width - margin)
    let above = selection.maxY + margin
    let y = above + height <= visibleFrame.maxY - margin ? above : selection.minY - height - margin
    return CGRect(x: x, y: min(max(y, visibleFrame.minY + margin), visibleFrame.maxY - height - margin), width: width, height: height)
}

@available(macOS 15.0, *)
@MainActor
final class SelectionTranslationModel: ObservableObject {
    @Published var interfaceLanguage = "zh-CN"
    @Published private(set) var expanded = false
    @Published private(set) var source: String
    @Published private(set) var target: String
    @Published private(set) var languages = ["en", "zh-Hans"]
    @Published private(set) var output = ""
    @Published private(set) var loading = false
    @Published private(set) var needsDownload = false
    @Published private(set) var downloadDeferred = false
    // 主动检查单独给出反馈，避免系统未重弹下载窗口时看起来按钮失效。
    @Published private(set) var checkingDownload = false
    @Published private(set) var downloadChecked = false
    @Published private(set) var failure: String?
    @Published private(set) var copied = false
    @Published private(set) var configuration: TranslationSession.Configuration?
    private(set) var original = ""
    private(set) var revision = 0
    var onClose: (() -> Void)?
    private let writeText: (String) -> Bool
    // 本次运行已提示过的语言组合，关闭后不因普通翻译再次弹出。
    private var promptedDownloads = Set<String>()
    // 只在当前浮窗等待语言包时检查安装状态，不触发系统下载提示。
    private var downloadMonitor: Task<Void, Never>?
    private let languageStatus: (Locale.Language, Locale.Language) async -> LanguageAvailability.Status
    private let downloadCheckInterval: Duration

    // 语言方向只保留在当前进程，重启后恢复默认值。
    init(source: String = "en", target: String = "zh-Hans",
         languageStatus: @escaping (Locale.Language, Locale.Language) async -> LanguageAvailability.Status = { source, target in
             await translationLanguageAvailability().status(from: source, to: target)
         }, downloadCheckInterval: Duration = .seconds(2), writeText: @escaping (String) -> Bool = { value in
        NSPasteboard.general.clearContents()
        return NSPasteboard.general.setString(value, forType: .string)
    }) {
        self.source = source
        self.target = target
        self.languageStatus = languageStatus
        self.downloadCheckInterval = downloadCheckInterval
        self.writeText = writeText
    }

    deinit { downloadMonitor?.cancel() }

    var chinese: Bool { interfaceLanguage == "zh-CN" }
    func text(_ chinese: String, _ english: String) -> String { self.chinese ? chinese : english }

    // 固定工具条与底栏占用，正文只在超出最大高度时滚动。
    func panelSize(width: CGFloat = TranslationPanelLayout.width) -> CGSize {
        guard expanded else { return CGSize(width: (chinese ? 40 : 66) + TranslationPanelLayout.shadowInset * 2, height: 26 + TranslationPanelLayout.shadowInset * 2) }
        let contentWidth = width - TranslationPanelLayout.horizontalPadding * 2 - TranslationPanelLayout.shadowInset * 2 - 8
        let bodyHeight = loading ? 76 : downloadDeferred && failure == nil ? 112 : failure.map { TranslationPanelLayout.textHeight($0, width: contentWidth) + 36 }
            ?? TranslationPanelLayout.textHeight(output, width: contentWidth)
        return CGSize(width: width, height: min(TranslationPanelLayout.maximumHeight, TranslationPanelLayout.chromeHeight + bodyHeight))
    }

    func languageName(_ identifier: String) -> String {
        if identifier == "zh-Hans" { return text("简体中文", "Simplified Chinese") }
        if identifier == "zh-Hant" { return text("繁体中文", "Traditional Chinese") }
        if identifier == "en" { return text("英语", "English") }
        return Locale(identifier: interfaceLanguage).localizedString(forIdentifier: identifier) ?? identifier
    }

    // 新选区只清理文本和请求，沿用本次运行中最后选择的语言方向。
    func select(_ value: String) {
        cancel()
        original = value
        output = ""
        failure = nil
        copied = false
    }

    func expand() { expanded = true; requestTranslation() }
    func setSource(_ value: String) { guard source != value else { return }; source = value; requestTranslation() }
    func setTarget(_ value: String) { guard target != value else { return }; target = value; requestTranslation() }
    func swap() { let previous = source; source = target; target = previous; requestTranslation() }

    func cancel() {
        stopDownloadMonitoring()
        revision += 1
        configuration = nil
        expanded = false
        loading = false
        needsDownload = false
        downloadDeferred = false
        checkingDownload = false
        downloadChecked = false
        original = ""
        output = ""
        failure = nil
        copied = false
    }

    // 同一语言直接展示原文，其余请求由可见 SwiftUI 视图中的系统会话执行。
    func requestTranslation() {
        guard expanded, !original.isEmpty else { return }
        stopDownloadMonitoring()
        revision += 1
        output = ""
        failure = nil
        copied = false
        needsDownload = false
        downloadDeferred = false
        checkingDownload = false
        downloadChecked = false
        if source == target {
            configuration = nil
            output = original
            loading = false
            return
        }
        loading = true
        let sourceLanguage = Locale.Language(identifier: source)
        let targetLanguage = Locale.Language(identifier: target)
        if var current = configuration, current.source == sourceLanguage, current.target == targetLanguage {
            current.invalidate()
            configuration = current
        } else {
            if #available(macOS 26.4, *) {
                configuration = TranslationSession.Configuration(source: sourceLanguage, target: targetLanguage, preferredStrategy: .lowLatency)
            } else { configuration = TranslationSession.Configuration(source: sourceLanguage, target: targetLanguage) }
        }
    }

    func loadLanguages() async {
        let available = await translationLanguageAvailability().supportedLanguages.map(\.minimalIdentifier)
        languages = Array(Set(available + ["en", "zh-Hans"])).sorted { languageName($0) < languageName($1) }
    }

    // 下载提示只自动出现一次，交换翻译方向也沿用同一语言组合的关闭记录。
    func beginPreparation(status: LanguageAvailability.Status) -> Bool {
        let pair = [source, target].sorted().joined(separator: "|")
        if status == .installed {
            stopDownloadMonitoring()
            promptedDownloads.remove(pair)
            needsDownload = false
            downloadDeferred = false
            return true
        }
        guard status == .supported else { return false }
        guard promptedDownloads.insert(pair).inserted else {
            deferDownload()
            return false
        }
        needsDownload = true
        return true
    }

    // 缺包时保留翻译浮窗中的说明，不隐藏、覆盖或重复创建系统下载窗口。
    func deferDownload() {
        loading = false
        needsDownload = false
        downloadDeferred = true
        downloadChecked = checkingDownload
        checkingDownload = false
        failure = nil
        monitorLanguageDownload()
    }

    // 定期只读查询系统安装状态，就绪后创建新会话翻译，不重复请求下载。
    private func monitorLanguageDownload() {
        stopDownloadMonitoring()
        guard expanded, downloadDeferred, !original.isEmpty else { return }
        let request = revision
        let sourceLanguage = Locale.Language(identifier: source)
        let targetLanguage = Locale.Language(identifier: target)
        downloadMonitor = Task { [weak self, languageStatus, downloadCheckInterval] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: downloadCheckInterval) }
                catch { return }
                let status = await languageStatus(sourceLanguage, targetLanguage)
                guard !Task.isCancelled, let self, self.expanded,
                      self.revision == request, self.downloadDeferred else { return }
                if status == .installed {
                    self.requestTranslation()
                    return
                }
                if status == .unsupported {
                    self.downloadMonitor = nil
                    self.downloadDeferred = false
                    self.failure = TranslationError.unsupportedLanguagePairing.localizedDescription
                    return
                }
            }
        }
    }

    // 关闭、切换语言及新选区都会取消旧检查，迟到的系统结果不能重新打开浮窗。
    private func stopDownloadMonitoring() {
        downloadMonitor?.cancel()
        downloadMonitor = nil
    }

    // 主动检查时重新查询并准备语言包；已在下载时系统会直接返回，不承诺重弹窗口。
    func requestDownload() {
        promptedDownloads.remove([source, target].sorted().joined(separator: "|"))
        requestTranslation()
        checkingDownload = loading
    }

    // 缺包时使用系统默认下载确认，已经安装的语言直接翻译。
    func translate(using session: TranslationSession, request: Int) async {
        let input = original
        guard expanded, loading, request == revision,
              session.sourceLanguage == Locale.Language(identifier: source), session.targetLanguage == Locale.Language(identifier: target) else { return }
        do {
            let availability = await languageStatus(Locale.Language(identifier: source), Locale.Language(identifier: target))
            try Task.checkCancellation()
            guard request == revision else { return }
            if availability == .unsupported { throw TranslationError.unsupportedLanguagePairing }
            guard beginPreparation(status: availability) else { return }
            if availability == .supported {
                try await session.prepareTranslation()
                let ready = await languageStatus(Locale.Language(identifier: source), Locale.Language(identifier: target))
                try Task.checkCancellation()
                guard request == revision else { return }
                guard ready == .installed else { deferDownload(); return }
            }
            needsDownload = false
            let response = try await session.translate(input)
            try Task.checkCancellation()
            complete(response.targetText, request: request)
        } catch {
            guard request == revision, expanded else { return }
            downloadDeferred = needsDownload
            loading = false
            needsDownload = false
            checkingDownload = false
            failure = error is CancellationError ? text("翻译已取消，可以重试。", "Translation cancelled. You can retry.") : error.localizedDescription
            if downloadDeferred { monitorLanguageDownload() }
        }
    }

    // 新选区、切换方向和关闭都会使旧请求失效，避免旧译文覆盖新结果。
    func complete(_ value: String, request: Int) {
        guard expanded, request == revision else { return }
        stopDownloadMonitoring()
        output = value
        loading = false
        needsDownload = false
        downloadDeferred = false
        checkingDownload = false
        downloadChecked = false
        failure = nil
    }

    // 只有用户显式点击复制时才写入剪贴板，现有历史监听会记录这次复制。
    func copyOutput() {
        guard expanded, !output.isEmpty, !loading else { return }
        copied = writeText(output)
    }
}

@available(macOS 15.0, *)
// 原生选择器填满分配到的宽度，避免 SwiftUI 根据语言名称居中留下浮动空隙。
struct TranslationLanguagePicker: NSViewRepresentable {
    // 监听异步语言列表和翻译方向变化，及时同步原生菜单。
    @ObservedObject var model: SelectionTranslationModel
    let source: Bool

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> NSPopUpButton {
        let button = NSPopUpButton(frame: .zero, pullsDown: false)
        button.controlSize = .small
        button.font = .systemFont(ofSize: 13)
        button.focusRingType = .none
        button.autoenablesItems = false
        button.target = context.coordinator
        button.action = #selector(Coordinator.selectLanguage(_:))
        button.setContentHuggingPriority(.defaultLow, for: .horizontal)
        button.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return button
    }

    func updateNSView(_ button: NSPopUpButton, context: Context) {
        let names = model.languages.map(model.languageName)
        if context.coordinator.languages != model.languages || button.itemTitles != names {
            let menu = NSMenu()
            for (identifier, name) in zip(model.languages, names) {
                let item = NSMenuItem(title: name, action: nil, keyEquivalent: "")
                item.representedObject = identifier
                menu.addItem(item)
            }
            button.menu = menu
            context.coordinator.languages = model.languages
        }
        context.coordinator.onSelect = source ? model.setSource : model.setTarget
        button.selectItem(at: button.indexOfItem(withRepresentedObject: source ? model.source : model.target))
        button.setAccessibilityLabel(source ? model.text("原文语言", "Source language") : model.text("目标语言", "Target language"))
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSPopUpButton, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? nsView.intrinsicContentSize.width, height: 22)
    }

    // 仅转发用户的菜单选择，不重置译文或替换系统下载会话。
    final class Coordinator: NSObject {
        var languages: [String] = []
        var onSelect: ((String) -> Void)?
        @objc func selectLanguage(_ button: NSPopUpButton) {
            guard let language = button.selectedItem?.representedObject as? String else { return }
            onSelect?(language)
        }
    }
}

// 白色面板使用固定文字颜色，避免跟随系统深色模式变成白字。
private enum TranslationPanelColors {
    static let text = Color(red: 0.16, green: 0.17, blue: 0.19)
    static let secondaryText = Color(red: 0.43, green: 0.45, blue: 0.48)
}

@available(macOS 15.0, *)
struct SelectionTranslationView: View {
    @ObservedObject var model: SelectionTranslationModel
    let expand: () -> Void

    var body: some View {
        let request = model.revision
        Group {
            if model.expanded {
                VStack(spacing: 10) {
                    HStack(spacing: 6) {
                        TranslationLanguagePicker(model: model, source: true).frame(minWidth: 0, maxWidth: .infinity).frame(height: 22)
                        Button(action: model.swap) { Image(systemName: "arrow.left.arrow.right").frame(width: 24, height: 22) }
                            .buttonStyle(.plain).foregroundStyle(TranslationPanelColors.secondaryText)
                            .help(model.text("交换翻译方向", "Swap languages"))
                        TranslationLanguagePicker(model: model, source: false).frame(minWidth: 0, maxWidth: .infinity).frame(height: 22)
                        Button { model.onClose?() } label: { Image(systemName: "xmark").frame(width: 24, height: 22) }
                            .buttonStyle(.plain).foregroundStyle(TranslationPanelColors.secondaryText)
                            .help(model.text("关闭", "Close"))
                    }.controlSize(.small)
                    Divider()
                    Group {
                        if model.loading {
                            VStack(spacing: 12) {
                                ProgressView().controlSize(.small)
                                Text(model.checkingDownload ? model.text("正在检查语言包…", "Checking language packs…") : model.needsDownload ? model.text("正在准备语言包，请按系统提示操作。", "Preparing language packs. Follow the system prompt if shown.") : model.text("正在翻译…", "Translating…"))
                                    .font(.system(size: 13)).foregroundStyle(TranslationPanelColors.secondaryText).multilineTextAlignment(.center)
                            }.frame(maxWidth: .infinity, maxHeight: .infinity)
                        } else if model.downloadDeferred && model.failure == nil {
                            VStack(spacing: 12) {
                                ProgressView().controlSize(.small)
                                Text(model.downloadChecked ? model.text("已检查：语言包尚未就绪。\n安装完成后会自动翻译。", "Checked: language packs are not ready yet.\nTranslation starts automatically when installed.") : model.text("等待系统语言包就绪，\n安装完成后会自动翻译。", "Waiting for system language packs.\nTranslation starts automatically when installed."))
                                    .font(.system(size: 13)).foregroundStyle(TranslationPanelColors.secondaryText).multilineTextAlignment(.center)
                                Button(model.text("检查下载状态", "Check download status"), action: model.requestDownload)
                                    .help(model.text("尚未下载时打开系统窗口；正在下载时系统不会重复弹窗。", "Opens the system prompt if needed. Downloads already in progress do not show another prompt."))
                            }.frame(maxWidth: .infinity, maxHeight: .infinity)
                        } else if let failure = model.failure {
                            VStack(spacing: 12) {
                                Text(failure).font(.system(size: 13)).foregroundStyle(TranslationPanelColors.secondaryText).textSelection(.enabled)
                                if model.downloadDeferred {
                                    Button(model.text("下载语言包", "Download languages"), action: model.requestDownload)
                                } else {
                                    Button(model.text("重新翻译", "Retry"), action: model.requestTranslation)
                                }
                            }.frame(maxWidth: .infinity, maxHeight: .infinity)
                        } else {
                            ScrollView {
                                Text(model.output).font(Font(TranslationPanelLayout.contentFont))
                                    .foregroundStyle(Color(nsColor: TranslationPanelLayout.contentColor))
                                    .lineSpacing(TranslationPanelLayout.contentLineSpacing).textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading).fixedSize(horizontal: false, vertical: true)
                                    .padding(.trailing, 8)
                                    .background(TranslationScrollAppearance().allowsHitTesting(false).accessibilityHidden(true))
                            }.frame(maxWidth: .infinity, maxHeight: .infinity)
                        }
                    }
                    HStack {
                        Text(model.text("Esc 关闭", "Esc to close")).font(.system(size: 11)).foregroundStyle(TranslationPanelColors.secondaryText)
                        Spacer()
                        Button(model.copied ? model.text("已复制", "Copied") : model.text("复制译文", "Copy translation"), action: model.copyOutput)
                            .buttonStyle(.plain).foregroundStyle(TranslationPanelColors.secondaryText).font(.system(size: 11)).padding(.horizontal, 4).frame(height: 22)
                            .disabled(model.loading || model.output.isEmpty).controlSize(.small)
                    }
                }.padding(TranslationPanelLayout.horizontalPadding)
                    .translationTask(model.configuration) { session in await model.translate(using: session, request: request) }
                    .task { await model.loadLanguages() }
            } else {
                Button(action: expand) {
                    Text(model.text("翻译", "Translate")).font(.system(size: 11, weight: .medium))
                        .frame(maxWidth: .infinity, maxHeight: .infinity).contentShape(Rectangle())
                }.buttonStyle(.plain)
            }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
            .foregroundStyle(TranslationPanelColors.text)
            .background(.white, in: RoundedRectangle(cornerRadius: model.expanded ? 10 : 6))
            .overlay(RoundedRectangle(cornerRadius: model.expanded ? 10 : 6).strokeBorder(Color.black.opacity(0.03), lineWidth: 0.5))
            .shadow(color: .black.opacity(0.08), radius: 3, x: 0, y: 1)
            .padding(TranslationPanelLayout.shadowInset)
            // preferredColorScheme 在嵌入视图中不一定生效，直接设置当前视图树的配色环境。
            .environment(\.colorScheme, .light)
            .tint(Color(red: 0.86, green: 0.38, blue: 0.15)).preferredColorScheme(.light)
    }
}
