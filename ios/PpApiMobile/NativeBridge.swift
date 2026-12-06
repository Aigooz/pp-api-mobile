import Foundation
import ImageIO
import Photos
import PhotosUI
import Security
import UIKit
import UniformTypeIdentifiers
import WebKit

private final class NativeRequest {
    let id: String
    let isStream: Bool
    let epoch: String
    var response: HTTPURLResponse?
    var body = Data()
    var lineBuffer = Data()
    var bridgeError: String?

    init(id: String, isStream: Bool, epoch: String) {
        self.id = id
        self.isStream = isStream
        self.epoch = epoch
    }
}

private final class ImageDownloadContext {
    let action: String
    let body: [String: Any]
    let epoch: String
    var bridgeError: String?

    init(action: String, body: [String: Any], epoch: String) {
        self.action = action
        self.body = body
        self.epoch = epoch
    }
}

final class NativeBridge: NSObject, WKScriptMessageHandler, URLSessionDataDelegate, URLSessionDownloadDelegate,
                         URLSessionTaskDelegate, PHPickerViewControllerDelegate {
    private static let secureService = "com.ppapi.mobile.auth"
    private static let secureAccount = "auth-vault-v1"
    private static let secureInstallMarkerKey = "ppSecureInstallMarkerV1"
    private static let maxReferenceBytes = 12 * 1024 * 1024
    private static let maxDownloadBytes = 40 * 1024 * 1024
    private static let maxHTTPResponseBytes = 32 * 1024 * 1024
    private static let maxSSEBufferBytes = 2 * 1024 * 1024
    private static let maxRequestBodyBytes = 32 * 1024 * 1024
    private static let maxActiveTransfers = 64
    private static let maxConnectionsPerHost = 16
    private static let maxImageSourceDimension = 16_384
    private static let maxImageSourcePixels = 80_000_000
    private static let maxRenderedImageDimension = 8_192
    private static let maxReferenceImageDimension = 2_048
    private static let maxReferenceImagePixels = 24_000_000
    private static let maxDataURLCharacters = (maxDownloadBytes * 4) / 3 + 4096
    weak var webView: WKWebView?
    weak var viewController: MobileViewController?

    private let queue = OperationQueue()
    private let stateLock = NSLock()
    private var session: URLSession!
    private lazy var imageSession: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.httpCookieStorage = nil
        return URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
    }()
    private var requests: [Int: NativeRequest] = [:]
    private var tasksByID: [String: URLSessionDataTask] = [:]
    private var imageDownloads: [Int: ImageDownloadContext] = [:]
    private var imageTasks: [Int: URLSessionDownloadTask] = [:]
    private var pendingImagePickID: String?
    private var pendingImagePickEpoch: String?
    private var documentEpoch = UUID().uuidString

    override init() {
        super.init()
        queue.name = "com.ppapi.mobile.network"
        queue.maxConcurrentOperationCount = 1
        let configuration = URLSessionConfiguration.default
        configuration.httpMaximumConnectionsPerHost = Self.maxConnectionsPerHost
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame,
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }

        switch action {
        case "http", "stream": startRequest(body, isStream: action == "stream")
        case "pickImage": pickImage(body["id"] as? String)
        case "canvasUpload": startCanvasUpload(body)
        case "saveImage", "shareImage": downloadImage(action: action, body: body)
        case "secureSet":
            if let id = body["id"] as? String, let value = body["value"] as? String {
                let saved = Self.secureWrite(value)
                if saved { viewController?.refreshSecureScripts() }
                evaluate("window.__nativeSecure", [id, saved])
            }
        case "abort": abort(body["id"] as? String)
        case "copy":
            if let text = body["text"] as? String { DispatchQueue.main.async { UIPasteboard.general.string = text } }
        case "open":
            if let raw = body["url"] as? String, let url = URL(string: raw) {
                DispatchQueue.main.async { self.viewController?.openExternal(url) }
            }
        case "vibrate":
            DispatchQueue.main.async {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
            }
        case "statusBar":
            if let dark = body["darkIcons"] as? Bool {
                let raw = body["color"] as? String
                DispatchQueue.main.async {
                    self.viewController?.setStatusBarStyle(dark: dark)
                    if let raw, let color = Self.color(raw) { self.viewController?.setStatusBarColor(color) }
                    else { self.viewController?.setStatusBarColor(nil) }
                }
            }
        case "keepAwake":
            if let on = body["on"] as? Bool {
                DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = on }
            }
        case "back":
            DispatchQueue.main.async { self.webView?.evaluateJavaScript("window.__ppBack && window.__ppBack()") }
        case "updateCheck", "updateDownload", "updateInstall", "updateResume", "updateCancel":
            let action = action
            let checkID = (body["check_id"] as? NSNumber)?.intValue
            DispatchQueue.main.async { self.viewController?.handleUpdate(action, checkID: checkID) }
        default: break
        }
    }

    private static func secureQuery() -> [String: Any] {
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: secureService,
            kSecAttrAccount as String: secureAccount
        ]
    }

    static func prepareSecureStorageForInstall() {
        let defaults = UserDefaults.standard
        guard !defaults.bool(forKey: secureInstallMarkerKey) else { return }
        let status = SecItemDelete(secureQuery() as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { return }
        defaults.set(true, forKey: secureInstallMarkerKey)
    }

    static func secureInitialJSON() -> String {
        var query = secureQuery()
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        let value: Any
        if status == errSecItemNotFound {
            value = ""
        } else if status == errSecSuccess, let data = result as? Data,
                  let string = String(data: data, encoding: .utf8) {
            value = string
        } else {
            value = NSNull()
        }
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let json = String(data: data, encoding: .utf8) else { return "null" }
        return String(json.dropFirst().dropLast())
    }

    private static func secureWrite(_ value: String) -> Bool {
        guard let data = value.data(using: .utf8) else { return false }
        let query = secureQuery()
        let updates: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]
        let status = SecItemUpdate(query as CFDictionary, updates as CFDictionary)
        if status == errSecSuccess { return true }
        guard status == errSecItemNotFound else { return false }
        var item = query
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        if session === imageSession {
            guard let url = request.url, Self.isAllowedImageDownload(url) else {
                if let context = imageContext(for: task.taskIdentifier) {
                    context.bridgeError = "图片下载被重定向到不安全的地址"
                }
                task.cancel()
                completionHandler(nil)
                return
            }
            var next = request
            if let originalURL = task.originalRequest?.url, !Self.sameOrigin(originalURL, url) {
                Self.stripSensitiveRedirectHeaders(&next)
            }
            completionHandler(next)
            return
        }
        guard let originalURL = task.originalRequest?.url,
              let url = request.url,
              Self.isAllowed(url),
              Self.sameOrigin(originalURL, url) else {
            if let state = requestState(for: task.taskIdentifier) {
                state.bridgeError = "网络重定向不符合请求安全约束"
            }
            task.cancel()
            completionHandler(nil)
            return
        }
        completionHandler(request)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask,
                    didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if let state = requestState(for: dataTask.taskIdentifier) {
            let http = response as? HTTPURLResponse
            state.response = http
            let streamingError = state.isStream && (http?.statusCode ?? 0) >= 400
            if (!state.isStream || streamingError), response.expectedContentLength > Int64(Self.maxHTTPResponseBytes) {
                state.bridgeError = "服务器响应超过大小上限"
                completionHandler(.cancel)
                return
            }
        }
        if let context = imageContext(for: dataTask.taskIdentifier),
           response.expectedContentLength > Int64(Self.maxDownloadBytes) {
            context.bridgeError = "图片下载超过大小上限"
            completionHandler(.cancel)
            return
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let state = requestState(for: dataTask.taskIdentifier) else { return }
        guard isCurrentEpoch(state.epoch) else {
            dataTask.cancel()
            return
        }
        if state.isStream, let status = state.response?.statusCode, status < 400 {
            guard data.count <= Self.maxSSEBufferBytes,
                  state.lineBuffer.count <= Self.maxSSEBufferBytes - data.count else {
                rejectDataTask(dataTask, state: state, message: "流式事件超过大小上限")
                return
            }
            consumeStreamData(data, state: state)
            if state.lineBuffer.count > Self.maxSSEBufferBytes {
                rejectDataTask(dataTask, state: state, message: "流式事件超过大小上限")
            }
        } else {
            guard data.count <= Self.maxHTTPResponseBytes,
                  state.body.count <= Self.maxHTTPResponseBytes - data.count else {
                rejectDataTask(dataTask, state: state, message: "服务器响应超过大小上限")
                return
            }
            state.body.append(data)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        stateLock.lock()
        let state = requests.removeValue(forKey: task.taskIdentifier)
        if let state, let current = tasksByID[state.id], current.taskIdentifier == task.taskIdentifier {
            tasksByID.removeValue(forKey: state.id)
        }
        stateLock.unlock()
        guard let state else {
            if let context = takeImageContext(taskID: task.taskIdentifier) {
                guard isCurrentEpoch(context.epoch) else { return }
                let message = context.bridgeError ?? error?.localizedDescription ?? "图片下载未完成"
                finishImage(context.action, body: context.body, error: message, epoch: context.epoch)
            }
            return
        }
        guard isCurrentEpoch(state.epoch) else { return }
        let status = state.response?.statusCode ?? 0
        let headers = headerJSON(state.response)

        if state.isStream {
            flushStreamBuffer(state)
            let failure: String?
            if let bridgeError = state.bridgeError {
                failure = bridgeError
            } else if let error = error {
                failure = error.localizedDescription
            } else if status >= 400 {
                failure = String(data: state.body, encoding: .utf8) ?? "HTTP \(status)"
            } else {
                failure = nil
            }
            evaluate("window.__nativeEnd", [state.id, failure as Any? ?? NSNull(), status])
        } else if let error = error {
            let message = state.bridgeError ?? error.localizedDescription
            let errorHeaders = (try? JSONSerialization.data(withJSONObject: ["error": message]))
                .flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
            evaluate("window.__nativeHttp", [state.id, 0, "", errorHeaders])
        } else {
            let text = String(data: state.body, encoding: .utf8) ?? ""
            evaluate("window.__nativeHttp", [state.id, status, Data(text.utf8).base64EncodedString(), headers])
        }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didWriteData bytesWritten: Int64, totalBytesWritten: Int64,
                    totalBytesExpectedToWrite: Int64) {
        guard session === imageSession, let context = imageContext(for: downloadTask.taskIdentifier) else { return }
        guard isCurrentEpoch(context.epoch) else {
            downloadTask.cancel()
            return
        }
        if totalBytesWritten > Int64(Self.maxDownloadBytes)
            || totalBytesExpectedToWrite > Int64(Self.maxDownloadBytes) {
            context.bridgeError = "图片下载超过大小上限"
            downloadTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didFinishDownloadingTo location: URL) {
        guard session === imageSession,
              let context = takeImageContext(taskID: downloadTask.taskIdentifier) else { return }
        guard isCurrentEpoch(context.epoch) else { return }
        guard let response = downloadTask.response as? HTTPURLResponse,
              (200..<300).contains(response.statusCode),
              response.url.map(Self.isAllowedImageDownload) ?? false else {
            finishImage(context.action, body: context.body, error: "图片下载失败", epoch: context.epoch)
            return
        }
        let values = try? location.resourceValues(forKeys: [.fileSizeKey])
        guard let fileSize = values?.fileSize, fileSize > 0, fileSize <= Self.maxDownloadBytes,
              let data = try? Data(contentsOf: location, options: [.mappedIfSafe]) else {
            finishImage(context.action, body: context.body, error: "图片下载失败或超过大小上限", epoch: context.epoch)
            return
        }
        let mime = Self.referenceMime(data: data, proposed: response.mimeType) ?? response.mimeType
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.processImageData(
                action: context.action,
                body: context.body,
                data: data,
                mime: mime,
                epoch: context.epoch
            )
        }
    }

    private func startRequest(_ body: [String: Any], isStream: Bool) {
        guard let id = body["id"] as? String,
              let method = body["method"] as? String,
              let rawURL = body["url"] as? String,
              let url = URL(string: rawURL), Self.isAllowed(url),
              ["GET", "POST", "PUT", "PATCH", "DELETE"].contains(method.uppercased()),
              (url.path != "/api/public/channel-status" || method.uppercased() == "GET"),
              (url.path != "/api/rankings" || method.uppercased() == "GET"),
              (url.path != "/rankings.html" || method.uppercased() == "GET"),
              (url.path != "/api/daycard/info" || method.uppercased() == "GET"),
              (url.path != "/api/daycard/buy" || method.uppercased() == "POST") else {
            fail(body["id"] as? String, isStream: isStream, message: "不支持的网络请求")
            return
        }

        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: isStream ? 300 : 120)
        request.httpMethod = method.uppercased()
        if let rawHeaders = body["headers"] as? String,
           let data = rawHeaders.data(using: .utf8),
           let headers = try? JSONSerialization.jsonObject(with: data) as? [String: String] {
            for (name, value) in headers where !["host", "content-length", "connection"].contains(name.lowercased()) {
                request.setValue(value, forHTTPHeaderField: name)
            }
        }
        if let payload = body["body"] as? String, !payload.isEmpty,
           !["GET", "DELETE"].contains(method.uppercased()) {
            let payloadData = Data(payload.utf8)
            guard payloadData.count <= Self.maxRequestBodyBytes else {
                fail(id, isStream: isStream, message: "请求内容超过大小上限")
                return
            }
            request.httpBody = payloadData
        }

        stateLock.lock()
        guard requests.count + imageDownloads.count < Self.maxActiveTransfers else {
            stateLock.unlock()
            fail(id, isStream: isStream, message: "并发请求数量超过上限")
            return
        }
        let state = NativeRequest(id: id, isStream: isStream, epoch: documentEpoch)
        let task = session.dataTask(with: request)
        let previous = tasksByID[id]
        if let previous {
            requests.removeValue(forKey: previous.taskIdentifier)
        }
        requests[task.taskIdentifier] = state
        tasksByID[id] = task
        stateLock.unlock()
        previous?.cancel()
        task.resume()
    }

    // MARK: - Image generation bridge

    private func pickImage(_ id: String?) {
        guard let id = id, !id.isEmpty else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            guard let presenter = self.viewController else {
                self.evaluate("window.__nativeImagePickResult", [id, [
                    "ok": false, "error": "系统相册暂时不可用", "cancelled": false, "completed": false,
                ]])
                return
            }
            guard self.pendingImagePickID == nil else {
                self.evaluate("window.__nativeImagePickResult", [id, [
                    "ok": false, "error": "相册选择窗口已打开", "cancelled": false, "completed": false,
                ]])
                return
            }
            self.pendingImagePickID = id
            self.pendingImagePickEpoch = self.currentEpoch()
            var configuration = PHPickerConfiguration(photoLibrary: .shared())
            configuration.filter = .images
            configuration.selectionLimit = 1
            configuration.preferredAssetRepresentationMode = .current
            let picker = PHPickerViewController(configuration: configuration)
            picker.delegate = self
            presenter.present(picker, animated: true) { [weak self] in
                guard let self = self,
                      self.pendingImagePickID == id,
                      presenter.presentedViewController !== picker else { return }
                self.pendingImagePickID = nil
                self.pendingImagePickEpoch = nil
                self.evaluate("window.__nativeImagePickResult", [id, [
                    "ok": false, "error": "系统相册暂时不可用", "cancelled": false, "completed": false,
                ]])
            }
        }
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        let requestID = pendingImagePickID
        let requestEpoch = pendingImagePickEpoch
        pendingImagePickID = nil
        pendingImagePickEpoch = nil
        picker.dismiss(animated: true)
        guard let requestID = requestID, let requestEpoch = requestEpoch,
              isCurrentEpoch(requestEpoch) else { return }
        guard let result = results.first else {
            evaluate("window.__nativeImagePickResult", [requestID, [
                "ok": false, "error": NSNull(), "cancelled": true, "completed": false,
            ]])
            return
        }
        let provider = result.itemProvider
        guard provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) else {
            evaluate("window.__nativeImagePickResult", [requestID, [
                "ok": false, "error": "请选择图片文件", "cancelled": false, "completed": false,
            ]])
            return
        }
        let typeIdentifier = provider.registeredTypeIdentifiers.first {
            UTType($0)?.conforms(to: .image) == true
        } ?? UTType.image.identifier
        provider.loadFileRepresentation(forTypeIdentifier: typeIdentifier) { [weak self] url, error in
            guard let self = self else { return }
            guard self.isCurrentEpoch(requestEpoch) else { return }
            do {
                let payload = try self.readReferenceImage(url: url, provider: provider, error: error)
                var result = payload
                result["ok"] = true
                result["error"] = NSNull()
                result["cancelled"] = false
                result["completed"] = false
                self.evaluate("window.__nativeImagePickResult", [requestID, result])
            } catch {
                let message = (error as NSError).localizedDescription
                self.evaluate("window.__nativeImagePickResult", [requestID, [
                    "ok": false, "error": message, "cancelled": false, "completed": false,
                ]])
            }
        }
    }

    private func readReferenceImage(url: URL?, provider: NSItemProvider, error: Error?) throws -> [String: Any] {
        if let error = error { throw error }
        guard let url = url else { throw ImageBridgeError("参考图读取失败") }
        let didAccess = url.startAccessingSecurityScopedResource()
        defer { if didAccess { url.stopAccessingSecurityScopedResource() } }
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        let byteCount = (attributes[.size] as? NSNumber)?.intValue ?? 0
        guard byteCount > 0 else { throw ImageBridgeError("参考图为空") }
        guard byteCount <= Self.maxReferenceBytes * 2 else { throw ImageBridgeError("参考图不能超过 12 MB") }
        let data = try Data(contentsOf: url, options: [.mappedIfSafe])
        let rawMime = provider.registeredTypeIdentifiers.lazy
            .compactMap { UTType($0)?.preferredMIMEType }
            .first(where: { $0.hasPrefix("image/") })
        let detectedMime = Self.referenceMime(data: data, proposed: rawMime)
        let info = try Self.imageInfo(data: data)
        let needsDownsample = info.width > Self.maxReferenceImageDimension
            || info.height > Self.maxReferenceImageDimension
            || info.pixelCount > Self.maxReferenceImagePixels
        var payload = data
        var mime = detectedMime
        if mime == nil || data.count > Self.maxReferenceBytes || needsDownsample {
            guard let image = Self.decodeImage(
                data: data,
                maxDimension: Self.maxReferenceImageDimension,
                maxPixels: Self.maxReferenceImagePixels
            ),
                  let jpeg = image.jpegData(compressionQuality: 0.86) else {
                throw ImageBridgeError("请选择 PNG、JPG 或 WebP 图片")
            }
            payload = jpeg
            mime = "image/jpeg"
        }
        guard let mime = mime, payload.count <= Self.maxReferenceBytes else {
            throw ImageBridgeError("参考图不能超过 12 MB")
        }
        let name = provider.suggestedName?.trimmingCharacters(in: .whitespacesAndNewlines)
        return [
            "dataUrl": "data:\(mime);base64,\(payload.base64EncodedString())",
            "mime": mime,
            "name": Self.referenceName(name, mime: mime),
            "size": payload.count,
        ]
    }

    private func startCanvasUpload(_ body: [String: Any]) {
        guard let id = body["id"] as? String,
              let rawURL = body["url"] as? String,
              let url = URL(string: rawURL),
              Self.isAllowed(url),
              url.path == "/api/v1/canvas/image-tasks",
              let headers = Self.dictionary(body["headers"]),
              let fields = Self.dictionary(body["fields"]),
              let encoded = body["base64"] as? String,
              let data = Data(base64Encoded: encoded),
              !data.isEmpty,
              data.count <= Self.maxReferenceBytes,
              let mime = body["mime"] as? String,
              ["image/png", "image/jpeg", "image/webp"].contains(mime.lowercased()) else {
            fail(body["id"] as? String, isStream: false, message: "参考图上传参数无效")
            return
        }
        let boundary = "PpApi-\(UUID().uuidString)"
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 180)
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        for (name, value) in headers where !["host", "content-length", "content-type", "connection"]
            .contains(name.lowercased()) {
            request.setValue(value, forHTTPHeaderField: name)
        }
        let name = Self.safeMultipartFileName(body["name"] as? String, mime: mime)
        let multipart = Self.multipartBody(boundary: boundary, fields: fields, file: (name, mime, data))
        guard multipart.count <= Self.maxRequestBodyBytes else {
            fail(id, isStream: false, message: "图片上传内容超过大小上限")
            return
        }
        request.httpBody = multipart

        stateLock.lock()
        guard requests.count + imageDownloads.count < Self.maxActiveTransfers else {
            stateLock.unlock()
            fail(id, isStream: false, message: "并发请求数量超过上限")
            return
        }
        let state = NativeRequest(id: id, isStream: false, epoch: documentEpoch)
        let task = session.dataTask(with: request)
        let previous = tasksByID[id]
        if let previous {
            requests.removeValue(forKey: previous.taskIdentifier)
        }
        requests[task.taskIdentifier] = state
        tasksByID[id] = task
        stateLock.unlock()
        previous?.cancel()
        task.resume()
    }

    private func downloadImage(action: String, body: [String: Any]) {
        guard let rawURL = body["url"] as? String, !rawURL.isEmpty else {
            finishImage(action, body: body, error: "图片地址无效")
            return
        }
        let epoch = currentEpoch()
        if rawURL.lowercased().hasPrefix("data:") {
            guard rawURL.utf8.count <= Self.maxDataURLCharacters else {
                finishImage(action, body: body, error: "图片内容超过大小上限", epoch: epoch)
                return
            }
            let parts = rawURL.split(separator: ",", maxSplits: 1, omittingEmptySubsequences: false)
            let media = String(parts.first ?? "")
            let rawMime = media.split(separator: ";").first.map(String.init) ?? ""
            let mime = rawMime.replacingOccurrences(of: "data:", with: "")
            guard parts.count == 2, let data = Data(base64Encoded: String(parts[1])),
                  !data.isEmpty, data.count <= Self.maxDownloadBytes else {
                finishImage(action, body: body, error: "图片内容无效或超过大小上限", epoch: epoch)
                return
            }
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                self?.processImageData(action: action, body: body, data: data, mime: mime, epoch: epoch)
            }
            return
        }
        guard let url = URL(string: rawURL), Self.isAllowedImageDownload(url) else {
            finishImage(action, body: body, error: "图片地址无效", epoch: epoch)
            return
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 120)
        request.setValue("PpAPI-iOS/1.0", forHTTPHeaderField: "User-Agent")
        request.setValue("image/*", forHTTPHeaderField: "Accept")
        if Self.isCanvasImageURL(url),
           let headers = Self.dictionary(body["headers"]),
           let authorization = headers["Authorization"],
           authorization.hasPrefix("Bearer "),
           authorization.count > 7 {
            request.setValue(authorization, forHTTPHeaderField: "Authorization")
        }
        stateLock.lock()
        guard requests.count + imageDownloads.count < Self.maxActiveTransfers else {
            stateLock.unlock()
            finishImage(action, body: body, error: "并发请求数量超过上限", epoch: epoch)
            return
        }
        let context = ImageDownloadContext(action: action, body: body, epoch: epoch)
        let task = imageSession.downloadTask(with: request)
        imageDownloads[task.taskIdentifier] = context
        imageTasks[task.taskIdentifier] = task
        stateLock.unlock()
        task.resume()
    }

    private func processImageData(action: String, body: [String: Any], data: Data, mime: String?, epoch: String) {
        guard isCurrentEpoch(epoch) else { return }
        guard !data.isEmpty, data.count <= Self.maxDownloadBytes,
              mime == nil || mime!.lowercased().hasPrefix("image/"),
              let image = Self.decodeImage(
                data: data,
                maxDimension: Self.maxRenderedImageDimension,
                maxPixels: Self.maxImageSourcePixels
              ) else {
            finishImage(action, body: body, error: "返回内容不是有效图片或尺寸超过上限", epoch: epoch)
            return
        }
        writeTemporaryImage(data: data, mime: mime, name: body["name"] as? String) { [weak self] result in
            guard let self = self else { return }
            guard self.isCurrentEpoch(epoch) else { return }
            switch result {
            case .success(let fileURL):
                if action == "saveImage" {
                    self.saveToPhotos(image, body: body, epoch: epoch)
                } else {
                    DispatchQueue.main.async {
                        guard self.isCurrentEpoch(epoch) else { return }
                        guard let presenter = self.viewController else {
                            self.finishImage(action, body: body, error: "暂时无法打开分享面板", epoch: epoch)
                            return
                        }
                        let sheet = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
                        if let popover = sheet.popoverPresentationController {
                            popover.sourceView = presenter.view
                            popover.sourceRect = CGRect(x: presenter.view.bounds.midX,
                                                       y: presenter.view.bounds.midY,
                                                       width: 1, height: 1)
                        }
                        sheet.completionWithItemsHandler = { _, completed, _, error in
                            if let error = error {
                                self.finishImage(action, body: body, error: error.localizedDescription, epoch: epoch)
                            } else {
                                self.finishImage(action, body: body, completed: completed, epoch: epoch)
                            }
                        }
                        presenter.present(sheet, animated: true)
                    }
                }
            case .failure(let error):
                self.finishImage(action, body: body, error: error.localizedDescription, epoch: epoch)
            }
        }
    }

    private func saveToPhotos(_ image: UIImage, body: [String: Any], epoch: String) {
        let complete: (Error?) -> Void = { [weak self] error in
            guard let self = self else { return }
            if let error = error {
                self.finishImage("saveImage", body: body, error: error.localizedDescription, epoch: epoch)
            } else {
                self.finishImage("saveImage", body: body, completed: true, epoch: epoch)
            }
        }
        if #available(iOS 14, *) {
            PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
                guard status == .authorized || status == .limited else {
                    complete(ImageBridgeError("请允许相册写入权限后再保存"))
                    return
                }
                PHPhotoLibrary.shared().performChanges({
                    PHAssetChangeRequest.creationRequestForAsset(from: image)
                }, completionHandler: { success, error in
                    complete(success ? nil : (error ?? ImageBridgeError("图片保存失败")))
                })
            }
        } else {
            PHPhotoLibrary.requestAuthorization { status in
                guard status == .authorized else {
                    complete(ImageBridgeError("请允许相册写入权限后再保存"))
                    return
                }
                PHPhotoLibrary.shared().performChanges({
                    PHAssetChangeRequest.creationRequestForAsset(from: image)
                }, completionHandler: { success, error in
                    complete(success ? nil : (error ?? ImageBridgeError("图片保存失败")))
                })
            }
        }
    }

    private func writeTemporaryImage(data: Data, mime: String?, name: String?,
                                     completion: @escaping (Result<URL, Error>) -> Void) {
        DispatchQueue.global(qos: .utility).async {
            do {
                let directory = FileManager.default.temporaryDirectory
                    .appendingPathComponent("pp-images", isDirectory: true)
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                let ext = mime.map(Self.fileExtension(for:)) ?? ".png"
                let raw = (name?.isEmpty == false ? (name! as NSString).deletingPathExtension :
                           "Pp-\(Int(Date().timeIntervalSince1970))")
                let safe = raw.replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "_", options: .regularExpression)
                let unique = String(UUID().uuidString.prefix(8))
                let url = directory.appendingPathComponent((safe.isEmpty ? "Pp-Image" : safe) + "-" + unique + ext)
                try data.write(to: url, options: [.atomic])
                completion(.success(url))
            } catch {
                completion(.failure(error))
            }
        }
    }

    private func finishImage(_ action: String, body: [String: Any], error: String? = nil,
                             completed: Bool = false, epoch: String? = nil) {
        let id = body["id"] as? String ?? ""
        let onComplete = action == "saveImage" ? "window.__nativeImageSaveResult" : "window.__nativeImageShareResult"
        evaluate(onComplete, [id, ["ok": error == nil, "error": error as Any? ?? NSNull(),
                                  "cancelled": false, "completed": completed]], epoch: epoch)
    }

    private func abort(_ id: String?) {
        guard let id = id else { return }
        stateLock.lock()
        let task = tasksByID.removeValue(forKey: id)
        if let task { requests.removeValue(forKey: task.taskIdentifier) }
        stateLock.unlock()
        task?.cancel()
    }

    func cancelAllRequests() {
        stateLock.lock()
        documentEpoch = UUID().uuidString
        pendingImagePickID = nil
        pendingImagePickEpoch = nil
        let dataTasks = Array(tasksByID.values)
        let downloadTasks = Array(imageTasks.values)
        requests.removeAll(keepingCapacity: false)
        tasksByID.removeAll(keepingCapacity: false)
        imageDownloads.removeAll(keepingCapacity: false)
        imageTasks.removeAll(keepingCapacity: false)
        stateLock.unlock()
        dataTasks.forEach { $0.cancel() }
        downloadTasks.forEach { $0.cancel() }
    }

    private func requestState(for taskID: Int) -> NativeRequest? {
        stateLock.lock()
        defer { stateLock.unlock() }
        return requests[taskID]
    }

    private func imageContext(for taskID: Int) -> ImageDownloadContext? {
        stateLock.lock()
        defer { stateLock.unlock() }
        return imageDownloads[taskID]
    }

    private func takeImageContext(taskID: Int) -> ImageDownloadContext? {
        stateLock.lock()
        defer { stateLock.unlock() }
        imageTasks.removeValue(forKey: taskID)
        return imageDownloads.removeValue(forKey: taskID)
    }

    private func currentEpoch() -> String {
        stateLock.lock()
        defer { stateLock.unlock() }
        return documentEpoch
    }

    private func isCurrentEpoch(_ epoch: String) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return documentEpoch == epoch
    }

    private func rejectDataTask(_ task: URLSessionDataTask, state: NativeRequest, message: String) {
        if state.bridgeError == nil { state.bridgeError = message }
        task.cancel()
    }

    private func consumeStreamData(_ data: Data, state: NativeRequest) {
        guard isCurrentEpoch(state.epoch) else {
            state.lineBuffer.removeAll(keepingCapacity: false)
            return
        }
        state.lineBuffer.append(data)
        while let newline = state.lineBuffer.firstIndex(of: 10) {
            var line = Data(state.lineBuffer[..<newline])
            state.lineBuffer.removeSubrange(...newline)
            if line.last == 13 { line.removeLast() }
            sendStreamLine(line, id: state.id, epoch: state.epoch)
        }
    }

    private func flushStreamBuffer(_ state: NativeRequest) {
        guard !state.lineBuffer.isEmpty else { return }
        var line = state.lineBuffer
        if line.last == 13 { line.removeLast() }
        state.lineBuffer.removeAll(keepingCapacity: false)
        sendStreamLine(line, id: state.id, epoch: state.epoch)
    }

    private func sendStreamLine(_ data: Data, id: String, epoch: String) {
        evaluate("window.__nativeChunk", [id, data.base64EncodedString()], epoch: epoch)
    }

    private func fail(_ id: String?, isStream: Bool, message: String) {
        guard let id = id else { return }
        if isStream {
            evaluate("window.__nativeEnd", [id, message, 0])
        } else {
            let headers = (try? JSONSerialization.data(withJSONObject: ["error": message]))
                .flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
            evaluate("window.__nativeHttp", [id, 0, "", headers])
        }
    }

    private func headerJSON(_ response: HTTPURLResponse?) -> String {
        let headers = Dictionary(uniqueKeysWithValues: (response?.allHeaderFields ?? [:]).compactMap { key, value -> (String, String)? in
            guard let key = key as? String else { return nil }
            return (key.lowercased(), String(describing: value))
        })
        guard let data = try? JSONSerialization.data(withJSONObject: headers),
              let value = String(data: data, encoding: .utf8) else { return "{}" }
        return value
    }

    private func evaluate(_ function: String, _ arguments: [Any], epoch: String? = nil) {
        if let epoch = epoch, !isCurrentEpoch(epoch) { return }
        guard JSONSerialization.isValidJSONObject(arguments),
              let data = try? JSONSerialization.data(withJSONObject: arguments, options: [.fragmentsAllowed]),
              let json = String(data: data, encoding: .utf8) else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if let epoch = epoch, !self.isCurrentEpoch(epoch) { return }
            self.webView?.evaluateJavaScript("\(function)?.apply(window, \(json))")
        }
    }

    private static func sameOrigin(_ lhs: URL, _ rhs: URL) -> Bool {
        guard let left = URLComponents(url: lhs, resolvingAgainstBaseURL: false),
              let right = URLComponents(url: rhs, resolvingAgainstBaseURL: false) else { return false }
        let leftPort = left.port ?? 443
        let rightPort = right.port ?? 443
        return left.scheme?.lowercased() == right.scheme?.lowercased()
            && left.host?.lowercased() == right.host?.lowercased()
            && leftPort == rightPort
    }

    private static func stripSensitiveRedirectHeaders(_ request: inout URLRequest) {
        request.setValue(nil, forHTTPHeaderField: "Authorization")
        request.setValue(nil, forHTTPHeaderField: "Cookie")
        request.setValue(nil, forHTTPHeaderField: "Proxy-Authorization")
    }

    private static func imageInfo(data: Data) throws -> ImageInfo {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetCount(source) > 0,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
              let height = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue else {
            throw ImageBridgeError("图片格式无法识别")
        }
        guard width > 0, height > 0,
              width <= maxImageSourceDimension, height <= maxImageSourceDimension,
              width <= maxImageSourcePixels / height else {
            throw ImageBridgeError("图片尺寸超过安全上限")
        }
        return ImageInfo(width: width, height: height)
    }

    private static func decodeImage(data: Data, maxDimension: Int, maxPixels: Int) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let info = try? imageInfo(data: data) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: min(maxDimension, max(info.width, info.height)),
            kCGImageSourceShouldCacheImmediately: true
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
              image.width > 0, image.height > 0,
              image.width <= maxDimension, image.height <= maxDimension,
              image.width <= maxPixels / image.height else { return nil }
        return UIImage(cgImage: image)
    }

    private static func isAllowed(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "https",
              url.user == nil, url.password == nil,
              url.port == nil || url.port == 443,
              let host = url.host?.lowercased() else { return false }
        if host == "ipkey.vip" {
            return url.path.hasPrefix("/api/v1/") || url.path == "/rankings.html"
                || url.path == "/api/public/channel-status"
                || url.path == "/api/rankings"
                || url.path == "/api/daycard/info" || url.path == "/api/daycard/buy"
        }
        if host == "api.ipkey.vip" { return url.path.hasPrefix("/v1/") }
        if host == "canvas.ipkey.vip" {
            return url.path == "/api/settings"
                || url.path == "/api/prompts"
                || url.path == "/api/auth/me"
                || url.path == "/sso/api"
                || url.path == "/api/v1/user-config"
                || url.path.hasPrefix("/api/v1/canvas/image-tasks")
        }
        return false
    }

    private static func dictionary(_ value: Any?) -> [String: String]? {
        guard let raw = value as? String, let data = raw.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        var result: [String: String] = [:]
        for (key, value) in object {
            if let value = value as? String { result[key] = value }
            else if let value = value as? NSNumber { result[key] = value.stringValue }
            else if value is NSNull { continue }
            else { return nil }
        }
        return result
    }

    private static func multipartBody(boundary: String, fields: [String: String],
                                      file: (String, String, Data)) -> Data {
        var body = Data()
        let newline = "\r\n"
        for (name, value) in fields.sorted(by: { $0.key < $1.key }) {
            body.append(Data("--\(boundary)\(newline)".utf8))
            body.append(Data("Content-Disposition: form-data; name=\"\(quoted(name))\"\(newline)\(newline)".utf8))
            body.append(Data(value.utf8))
            body.append(Data(newline.utf8))
        }
        body.append(Data("--\(boundary)\(newline)".utf8))
        body.append(Data("Content-Disposition: form-data; name=\"image\"; filename=\"\(quoted(file.0))\"\(newline)".utf8))
        body.append(Data("Content-Type: \(file.1)\(newline)\(newline)".utf8))
        body.append(file.2)
        body.append(Data("\(newline)--\(boundary)--\(newline)".utf8))
        return body
    }

    private static func quoted(_ value: String) -> String {
        let safe = value.replacingOccurrences(of: "[^A-Za-z0-9._ -]", with: "_", options: .regularExpression)
        return safe.isEmpty ? "_" : String(safe.prefix(120))
    }

    private static func safeMultipartFileName(_ raw: String?, mime: String) -> String {
        let ext = fileExtension(for: mime)
        var name = quoted((raw as NSString?)?.lastPathComponent ?? "")
        if name.isEmpty { name = "reference" }
        if (name as NSString).pathExtension.isEmpty { name += ext }
        return String(name.prefix(120))
    }

    private static func referenceName(_ raw: String?, mime: String) -> String {
        let name = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return safeMultipartFileName(name.isEmpty ? "reference" : name, mime: mime)
    }

    private static func fileExtension(for mime: String) -> String {
        guard let ext = UTType(mimeType: mime)?.preferredFilenameExtension,
              !ext.isEmpty,
              ext.unicodeScalars.allSatisfy({ CharacterSet.alphanumerics.contains($0) }) else {
            return ".png"
        }
        return "." + ext.lowercased()
    }

    private static func referenceMime(data: Data, proposed: String?) -> String? {
        if data.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
            return "image/png"
        }
        if data.starts(with: [0xFF, 0xD8, 0xFF]) { return "image/jpeg" }
        if data.count >= 12, data.prefix(4) == Data("RIFF".utf8),
           data.subdata(in: 8..<12) == Data("WEBP".utf8) {
            return "image/webp"
        }
        let normalized = proposed?.lowercased() ?? ""
        return ["image/png", "image/jpeg", "image/webp"].contains(normalized) ? normalized : nil
    }

    private static func isAllowedImageDownload(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "https",
              url.user == nil, url.password == nil,
              url.port == nil || url.port == 443,
              let host = url.host?.lowercased() else { return false }
        if host == "canvas.ipkey.vip" {
            return url.path.hasPrefix("/api/prompts")
                || url.path.hasPrefix("/api/v1/canvas/")
                || url.path.hasPrefix("/api/files/")
                || url.path == "/api/proxy-image"
                || url.path.hasPrefix("/pimg/")
        }
        return !isPrivateImageHost(host)
    }

    private static func isCanvasImageURL(_ url: URL) -> Bool {
        let host = url.host?.lowercased() ?? ""
        if host == "canvas.ipkey.vip" || host == "127.0.0.1" || host == "localhost" {
            return true
        }
        return isPrivateImageHost(host)
    }

    private static func isPrivateImageHost(_ rawHost: String) -> Bool {
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]")).lowercased()
        if host == "localhost" || host == "host.docker.internal"
            || host.hasSuffix(".localhost") || host.hasSuffix(".local")
            || host == "::1" || host.hasPrefix("fc") || host.hasPrefix("fd")
            || host.hasPrefix("fe8") || host.hasPrefix("fe9")
            || host.hasPrefix("fea") || host.hasPrefix("feb") {
            return true
        }
        let parts = host.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 4, parts.allSatisfy({ (0...255).contains($0) }) else {
            return host.contains(":")
        }
        return parts[0] == 10 || parts[0] == 127 || parts[0] == 0
            || (parts[0] == 100 && (64...127).contains(parts[1]))
            || (parts[0] == 169 && parts[1] == 254)
            || (parts[0] == 172 && (16...31).contains(parts[1]))
            || (parts[0] == 192 && parts[1] == 168)
    }

    private static func color(_ raw: String) -> UIColor? {
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.hasPrefix("#") { value.removeFirst() }
        guard value.count == 6 || value.count == 8, let number = UInt64(value, radix: 16) else { return nil }
        let hasAlpha = value.count == 8
        let red = CGFloat((number >> (hasAlpha ? 24 : 16)) & 0xff) / 255
        let green = CGFloat((number >> (hasAlpha ? 16 : 8)) & 0xff) / 255
        let blue = CGFloat((number >> (hasAlpha ? 8 : 0)) & 0xff) / 255
        let alpha = hasAlpha ? CGFloat(number & 0xff) / 255 : 1
        return UIColor(red: red, green: green, blue: blue, alpha: alpha)
    }
}

private struct ImageInfo {
    let width: Int
    let height: Int
    var pixelCount: Int { width * height }
}

private struct ImageBridgeError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}
