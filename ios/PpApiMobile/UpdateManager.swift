import CryptoKit
import Foundation
import UIKit

private struct StoredUpdateState: Codable {
    var version: String
    var tag: String
    var notes: String
    var expectedURL: String
    var expectedDigest: String
    var expectedSize: Int64
    var state: String
    var message: String
    var downloaded: Int64
    var total: Int64
    var attempt: Int
    var savedFileName: String?
}

/// In-app updater for iOS: streams the unsigned IPA from the GitHub release with
/// live progress, keeps resume data so a slow link never loses work, and exports
/// the finished file through the share sheet (installing still needs a signature).
final class UpdateManager: NSObject, URLSessionDownloadDelegate {
    static let shared = UpdateManager()

    static let assetName = "Pp-API-iOS-unsigned.ipa"
    private static let repository = "Aigooz/pp-api-mobile"
    private static let latest = URL(string: "https://api.github.com/repos/Aigooz/pp-api-mobile/releases/latest")!
    private static let maxPackageBytes: Int64 = 200 * 1024 * 1024
    private static let maxReleaseMetadataBytes = 2 * 1024 * 1024
    private static let maxResumeDataBytes = 8 * 1024 * 1024
    private static let maxStateBytes = 512 * 1024
    private static let maxAttempts = 20
    private static let stateFileName = "update-state.json"
    private static let resumeFileName = "download.resume"
    private static let digestPattern = #"^sha256:[0-9A-Fa-f]{64}$"#
    private static let redirectAssetPathPattern =
        #"^/github-production-release-asset(?:-[0-9a-z]+)?/[0-9]+/[0-9A-Fa-f-]+$"#

    /// Called on the main thread with (status, payload) for window.__nativeUpdate.
    var onStatus: ((String, [String: Any]) -> Void)?
    /// Same payload, pushed through window.__ppUpdateTick so the page can refresh
    /// the visible progress without re-rendering the whole update view.
    var onTick: (([String: Any]) -> Void)?
    /// Called when the page asks to install/export the finished package.
    var onExport: ((URL) -> Void)?

    private var session: URLSession?
    private var download: URLSessionDownloadTask?
    private var resumeData: Data?
    private var releaseInfo: [String: Any] = [:]
    private var savedFile: URL?
    private var savedFileName: String?
    private var expectedURL = ""
    private var expectedDigest = ""
    private var expectedSize: Int64 = 0
    private var checkTask: URLSessionDataTask?
    private var checkSequence = 0
    private var checkGeneration = 0
    private var activeCheckID = 0
    private var lastTick = Date()
    private var lastBytes: Int64 = 0
    private var lastPublish = Date.distantPast
    private var lastStatePersist = Date.distantPast

    private(set) var downloaded: Int64 = 0
    private(set) var total: Int64 = 0
    private(set) var speed: Int64 = 0
    private(set) var attempt = 1
    private(set) var state = "idle"
    private(set) var message = ""
    private var busy = false

    override init() {
        super.init()
        restorePersistedState()
    }

    static func currentVersion() -> String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"
    }

    private static func version(fromTag tag: String) -> String? {
        guard tag.first == "v" else { return nil }
        let version = String(tag.dropFirst())
        let pattern = #"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$"#
        guard version.range(of: pattern, options: .regularExpression) != nil else { return nil }
        return version
    }

    static func compare(_ lhs: String, _ rhs: String) -> Int? {
        func components(_ value: String) -> [Substring]? {
            let pattern = #"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$"#
            guard value.range(of: pattern, options: .regularExpression) != nil else { return nil }
            return value.split(separator: ".", omittingEmptySubsequences: false)
        }
        guard let left = components(lhs), let right = components(rhs) else { return nil }
        for index in 0..<3 {
            let a = left[index], b = right[index]
            if a.count != b.count { return a.count > b.count ? 1 : -1 }
            if a != b { return a > b ? 1 : -1 }
        }
        return 0
    }

    func snapshot() -> String {
        let payload: [String: Any] = [
            "downloaded": downloaded, "total": total, "speed": speed,
            "attempt": attempt, "state": state, "message": message,
            "running": state == "downloading"
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let text = String(data: data, encoding: .utf8) else { return "{}" }
        return text
    }

    private func publish(_ status: String, tick: Bool = false) {
        var payload = releaseInfo
        payload["downloaded"] = downloaded
        payload["total"] = total > 0 ? total : expectedSize
        payload["speed"] = speed
        payload["attempt"] = attempt
        payload["state"] = state
        payload["message"] = message
        if activeCheckID > 0 { payload["check_id"] = activeCheckID }
        if tick { payload["tick"] = true }
        if tick { onTick?(payload) } else { onStatus?(status, payload) }
    }

    private func fail(_ text: String) {
        busy = false
        download = nil
        checkTask = nil
        state = "error"
        message = text
        speed = 0
        persistState()
        publish("error")
    }

    // MARK: - Check

    func check(requestedCheckID: Int? = nil) {
        if busy {
            guard state == "checking" else { return }
            checkTask?.cancel()
            checkTask = nil
            activeCheckID = 0
            busy = false
        }
        checkSequence += 1
        let checkID = requestedCheckID.flatMap { $0 > 0 ? $0 : nil } ?? checkSequence
        checkSequence = max(checkSequence, checkID)
        checkGeneration += 1
        let generation = checkGeneration
        activeCheckID = checkID
        busy = true
        speed = 0
        state = "checking"
        message = ""
        publish("checking")
        var request = URLRequest(url: Self.latest, timeoutInterval: 30)
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.setValue("PpApiMobile-iOS", forHTTPHeaderField: "User-Agent")
        let task = URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            DispatchQueue.main.async {
                guard let self = self else { return }
                guard self.checkGeneration == generation else { return }
                self.checkTask = nil
                self.busy = false
                guard error == nil,
                      let http = response as? HTTPURLResponse, http.statusCode == 200,
                      let data = data,
                      data.count <= Self.maxReleaseMetadataBytes,
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let tag = json["tag_name"] as? String else {
                    self.fail("无法连接 GitHub 检查更新")
                    return
                }
                guard let version = Self.version(fromTag: tag) else {
                    self.fail("GitHub 发布标签不符合 SemVer vMAJOR.MINOR.PATCH")
                    return
                }
                guard let comparison = Self.compare(version, Self.currentVersion()) else {
                    self.fail("当前客户端版本号无效")
                    return
                }
                if comparison <= 0 {
                    self.releaseInfo = [:]
                    self.expectedURL = ""
                    self.expectedDigest = ""
                    self.expectedSize = 0
                    self.savedFile = nil
                    self.savedFileName = nil
                    self.resumeData = nil
                    self.removeResumeData()
                    self.cleanPackageFiles(except: nil)
                    self.downloaded = 0
                    self.total = 0
                    self.state = "current"
                    self.message = ""
                    self.removeStateFile()
                    self.publish("current")
                    return
                }
                let assets = json["assets"] as? [[String: Any]] ?? []
                let matches = assets.filter({ ($0["name"] as? String) == Self.assetName })
                guard matches.count == 1, let asset = matches.first else {
                    self.fail("该版本没有提供 iOS 安装包")
                    return
                }
                guard (asset["state"] as? String) == "uploaded" else {
                    self.fail("iOS 安装包尚未完成上传")
                    return
                }
                guard let size = Self.int64Value(asset["size"]),
                      size > 0, size <= Self.maxPackageBytes else {
                    self.fail("iOS 安装包大小无效")
                    return
                }
                guard let digest = asset["digest"] as? String,
                      digest.range(of: Self.digestPattern, options: .regularExpression) != nil else {
                    self.fail("iOS 安装包缺少有效的 SHA-256 校验值")
                    return
                }
                guard let rawURL = asset["browser_download_url"] as? String else {
                    self.fail("iOS 安装包下载地址无效")
                    return
                }
                let expectedURL =
                    "https://github.com/\(Self.repository)/releases/download/\(tag)/\(Self.assetName)"
                guard rawURL == expectedURL else {
                    self.fail("iOS 安装包下载地址不受信任")
                    return
                }
                let identityChanged = self.expectedURL != expectedURL || self.expectedDigest != digest
                if identityChanged {
                    self.resumeData = nil
                    self.savedFile = nil
                    self.savedFileName = nil
                    self.removeResumeData()
                    self.cleanPackageFiles(except: nil)
                }
                let notes = json["body"] as? String ?? ""
                self.releaseInfo = [
                    "version": version,
                    "tag": tag,
                    "notes": notes,
                    "size": size
                ]
                self.expectedURL = expectedURL
                self.expectedDigest = digest
                self.expectedSize = size
                let target = self.packageURL(version: version, digest: digest)
                self.cleanPackageFiles(except: target?.path)
                if let target = target, FileManager.default.fileExists(atPath: target.path),
                   Self.fileSize(target) == size {
                    self.savedFile = target
                    self.savedFileName = target.lastPathComponent
                    self.state = "ready"
                    self.downloaded = size
                } else {
                    if let target = target { try? FileManager.default.removeItem(at: target) }
                    self.savedFile = nil
                    self.savedFileName = nil
                    self.state = "available"
                    self.downloaded = self.resumeData == nil
                        ? 0
                        : min(max(0, self.downloaded), size)
                }
                self.total = size
                self.message = ""
                self.persistState()
                self.publish(self.state == "ready" ? "ready" : "available")
            }
        }
        checkTask = task
        task.resume()
    }

    // MARK: - Download

    func resume() {
        if state == "checking" && busy { publish("checking"); return }
        if state == "downloading" && busy { publish("downloading"); return }
        if state == "verifying" && busy {
            publish("downloading", tick: true)
            return
        }
        if state == "ready" {
            guard let file = savedFile, FileManager.default.fileExists(atPath: file.path) else {
                fail("下载文件已丢失，请重新下载")
                return
            }
            publish("ready")
            return
        }
        if resumeData != nil,
           !expectedURL.isEmpty, let url = URL(string: expectedURL),
           Self.isExpectedReleaseURL(url, expectedURL: expectedURL),
           expectedSize > 0, expectedSize <= Self.maxPackageBytes,
           expectedDigest.range(of: Self.digestPattern, options: .regularExpression) != nil {
            state = "downloading"
            message = ""
            persistState()
            publish("downloading")
            startTask()
            return
        }
        if state == "available" || state == "cancelled" {
            state = "available"
            message = ""
            persistState()
            publish("available")
        } else if state == "current" {
            publish("current")
        } else if state == "error" {
            publish("error")
        }
    }

    func startDownload() {
        guard !busy else { return }
        guard !releaseInfo.isEmpty,
              let version = releaseInfo["version"] as? String,
              let comparison = Self.compare(version, Self.currentVersion()), comparison > 0 else {
            check()
            return
        }
        guard let url = URL(string: expectedURL), Self.isExpectedReleaseURL(url, expectedURL: expectedURL),
              expectedSize > 0, expectedSize <= Self.maxPackageBytes,
              expectedDigest.range(of: Self.digestPattern, options: .regularExpression) != nil else {
            fail("更新包信息不完整或不可信")
            return
        }
        attempt = 1
        let hasResumeData = resumeData != nil
        downloaded = hasResumeData ? min(max(0, downloaded), expectedSize) : 0
        total = expectedSize
        if !hasResumeData { removeResumeData() }
        savedFile = nil
        savedFileName = nil
        let target = packageURL(version: version, digest: expectedDigest)
        cleanPackageFiles(except: target?.path)
        if let target = target { try? FileManager.default.removeItem(at: target) }
        state = "downloading"
        message = ""
        persistState()
        publish("downloading")
        startTask()
    }

    func cancel() {
        guard state == "downloading" || state == "verifying" else { return }
        if state == "verifying" {
            busy = false
            state = "cancelled"
            message = "已取消下载"
            speed = 0
            downloaded = 0
            total = expectedSize
            if let file = savedFile { try? FileManager.default.removeItem(at: file) }
            savedFile = nil
            savedFileName = nil
            persistState()
            publish("error")
            return
        }
        let task = download
        download = nil
        busy = false
        state = "cancelled"
        message = "已取消下载"
        speed = 0
        total = expectedSize
        let cancelledURL = expectedURL
        let cancelledDigest = expectedDigest
        task?.cancel(byProducingResumeData: { [weak self] data in
            DispatchQueue.main.async {
                guard let self = self else { return }
                guard self.state == "cancelled", self.download == nil,
                      self.expectedURL == cancelledURL,
                      self.expectedDigest == cancelledDigest else { return }
                self.resumeData = data
                self.persistState()
            }
        })
        persistState()
        publish("error")
    }

    func install() {
        guard state == "ready",
              let file = savedFile, FileManager.default.fileExists(atPath: file.path) else {
            fail("请先下载更新")
            return
        }
        busy = true
        state = "verifying"
        message = "正在校验安装包"
        persistState()
        publish("downloading")
        let size = expectedSize
        let digest = expectedDigest
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let failure = Self.verifyPackage(at: file, expectedSize: size, expectedDigest: digest)
            DispatchQueue.main.async {
                guard let self = self, self.state == "verifying", self.savedFile == file else { return }
                if let failure = failure {
                    try? FileManager.default.removeItem(at: file)
                    self.savedFile = nil
                    self.savedFileName = nil
                    self.downloaded = 0
                    self.total = self.expectedSize
                    self.fail(failure + "，请重新下载")
                    return
                }
                self.busy = false
                self.state = "ready"
                self.message = ""
                self.persistState()
                self.publish("ready")
                self.onExport?(file)
            }
        }
    }

    private func startTask() {
        guard let url = URL(string: expectedURL), Self.isExpectedReleaseURL(url, expectedURL: expectedURL) else {
            fail("下载地址无效")
            return
        }
        busy = true
        lastTick = Date()
        lastBytes = downloaded
        let configuration = URLSessionConfiguration.default
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        // The request timeout is the idle gap between packets, not the whole
        // transfer, so a slow link keeps going as long as data still arrives.
        configuration.timeoutIntervalForRequest = 180
        configuration.timeoutIntervalForResource = 60 * 60 * 24 * 2
        session?.invalidateAndCancel()
        let created = URLSession(configuration: configuration, delegate: self, delegateQueue: .main)
        session = created
        let task: URLSessionDownloadTask
        if let data = resumeData {
            task = created.downloadTask(withResumeData: data)
        } else {
            var request = URLRequest(url: url)
            request.setValue("PpApiMobile-iOS", forHTTPHeaderField: "User-Agent")
            task = created.downloadTask(with: request)
        }
        download = task
        task.resume()
    }

    private func retryOrFail(_ text: String) {
        busy = false
        download = nil
        speed = 0
        guard attempt < Self.maxAttempts else {
            fail(text + "（已重试 " + String(attempt) + " 次）")
            return
        }
        let delay = min(20.0, pow(2.0, Double(attempt - 1)))
        attempt += 1
        state = "downloading"
        message = text
        persistState()
        publish("downloading")
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self = self, self.state == "downloading" else { return }
            self.startTask()
        }
    }

    func persistNow() {
        persistState()
    }

    private static func updateDirectory() -> URL? {
        let manager = FileManager.default
        guard let base = manager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            return nil
        }
        var directory = base.appendingPathComponent("PpApiUpdates", isDirectory: true)
        do {
            try manager.createDirectory(at: directory, withIntermediateDirectories: true)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? directory.setResourceValues(values)
            return directory
        } catch {
            return nil
        }
    }

    private func stateFileURL() -> URL? {
        Self.updateDirectory()?.appendingPathComponent(Self.stateFileName)
    }

    private func resumeFileURL() -> URL? {
        Self.updateDirectory()?.appendingPathComponent(Self.resumeFileName)
    }

    private func packageURL(version: String, digest: String) -> URL? {
        guard let directory = Self.updateDirectory() else { return nil }
        let safeVersion = version.replacingOccurrences(
            of: "[^0-9A-Za-z._-]",
            with: "_",
            options: .regularExpression
        )
        let hex = digest.hasPrefix("sha256:") ? String(digest.dropFirst(7)) : digest
        let suffix = String(hex.prefix(16))
        return directory.appendingPathComponent("Pp-API-\(safeVersion)-\(suffix).ipa")
    }

    private func cleanPackageFiles(except keepPath: String?) {
        guard let directory = Self.updateDirectory(),
              let files = try? FileManager.default.contentsOfDirectory(
                at: directory,
                includingPropertiesForKeys: nil,
                options: [.skipsHiddenFiles]
              ) else { return }
        for file in files where file.pathExtension.lowercased() == "ipa" {
            if let keepPath = keepPath, file.path == keepPath { continue }
            try? FileManager.default.removeItem(at: file)
        }
    }

    private func persistResumeData() {
        guard let url = resumeFileURL() else { return }
        guard let data = resumeData else {
            try? FileManager.default.removeItem(at: url)
            return
        }
        guard data.count <= Self.maxResumeDataBytes else {
            try? FileManager.default.removeItem(at: url)
            return
        }
        try? data.write(to: url, options: [.atomic])
        Self.excludeFromBackup(url)
    }

    private func removeResumeData() {
        if let url = resumeFileURL() { try? FileManager.default.removeItem(at: url) }
    }

    private func removeStateFile() {
        if let url = stateFileURL() { try? FileManager.default.removeItem(at: url) }
    }

    private func persistState() {
        guard state != "idle", state != "checking",
              !releaseInfo.isEmpty || state == "current",
              let url = stateFileURL() else { return }
        var stored = StoredUpdateState(
            version: releaseInfo["version"] as? String ?? "",
            tag: releaseInfo["tag"] as? String ?? "",
            notes: releaseInfo["notes"] as? String ?? "",
            expectedURL: expectedURL,
            expectedDigest: expectedDigest,
            expectedSize: expectedSize,
            state: state,
            message: message,
            downloaded: downloaded,
            total: total,
            attempt: attempt,
            savedFileName: savedFileName
        )
        guard var data = try? JSONEncoder().encode(stored) else { return }
        if data.count > Self.maxStateBytes {
            stored.notes = ""
            guard let compact = try? JSONEncoder().encode(stored) else { return }
            data = compact
        }
        guard data.count <= Self.maxStateBytes else { return }
        try? data.write(to: url, options: [.atomic])
        Self.excludeFromBackup(url)
    }

    private func restorePersistedState() {
        guard let stateURL = stateFileURL(),
              let data = try? Data(contentsOf: stateURL),
              data.count <= Self.maxStateBytes,
              let stored = try? JSONDecoder().decode(StoredUpdateState.self, from: data) else {
            removeStateFile()
            removeResumeData()
            return
        }
        guard let comparison = Self.compare(stored.version, Self.currentVersion()) else {
            removeStateFile()
            removeResumeData()
            return
        }
        if comparison <= 0 {
            releaseInfo = [:]
            expectedURL = ""
            expectedDigest = ""
            expectedSize = 0
            savedFile = nil
            savedFileName = nil
            resumeData = nil
            downloaded = 0
            total = 0
            state = "current"
            message = ""
            cleanPackageFiles(except: nil)
            removeResumeData()
            removeStateFile()
            return
        }
        guard !stored.tag.isEmpty,
              Self.version(fromTag: stored.tag) == stored.version,
              stored.expectedURL ==
                "https://github.com/\(Self.repository)/releases/download/\(stored.tag)/\(Self.assetName)",
              let expectedURLValue = URL(string: stored.expectedURL),
              Self.isExpectedReleaseURL(expectedURLValue, expectedURL: stored.expectedURL),
              stored.expectedSize > 0, stored.expectedSize <= Self.maxPackageBytes,
              stored.expectedDigest.range(of: Self.digestPattern, options: .regularExpression) != nil else {
            removeStateFile()
            removeResumeData()
            return
        }

        releaseInfo = [
            "version": stored.version,
            "tag": stored.tag,
            "notes": stored.notes,
            "size": stored.expectedSize
        ]
        expectedURL = stored.expectedURL
        expectedDigest = stored.expectedDigest
        expectedSize = stored.expectedSize
        total = stored.expectedSize
        attempt = min(Self.maxAttempts, max(1, stored.attempt))
        activeCheckID = 0
        busy = false

        var target: URL?
        if let rawName = stored.savedFileName,
           let expectedTarget = packageURL(version: stored.version, digest: stored.expectedDigest),
           rawName == expectedTarget.lastPathComponent {
            if FileManager.default.fileExists(atPath: expectedTarget.path),
               Self.fileSize(expectedTarget) == stored.expectedSize {
                target = expectedTarget
            } else {
                try? FileManager.default.removeItem(at: expectedTarget)
            }
        }
        if target == nil,
           let candidate = packageURL(version: stored.version, digest: stored.expectedDigest),
           FileManager.default.fileExists(atPath: candidate.path),
           Self.fileSize(candidate) == stored.expectedSize {
            target = candidate
        }
        if target == nil, let resumeURL = resumeFileURL(),
           let data = try? Data(contentsOf: resumeURL),
           data.count <= Self.maxResumeDataBytes {
            resumeData = data
        } else {
            resumeData = nil
            if target == nil { removeResumeData() }
        }
        cleanPackageFiles(except: target?.path)
        savedFile = target
        savedFileName = target?.lastPathComponent
        downloaded = target == nil ? min(max(0, stored.downloaded), stored.expectedSize) : stored.expectedSize

        switch stored.state {
        case "ready", "verifying":
            state = target == nil ? (resumeData == nil ? "available" : "cancelled") : "ready"
            message = target == nil && resumeData != nil ? "可继续下载" : ""
        case "downloading", "cancelled":
            state = resumeData == nil ? "available" : "cancelled"
            message = resumeData == nil ? "" : "可继续下载"
        case "error":
            state = "error"
            message = stored.message
        case "available":
            state = "available"
            message = ""
        default:
            state = "idle"
            message = ""
        }
        if state == "idle" {
            removeStateFile()
            removeResumeData()
        }
    }

    private static func excludeFromBackup(_ url: URL) {
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var mutable = url
        try? mutable.setResourceValues(values)
    }

    private static func int64Value(_ value: Any?) -> Int64? {
        guard !(value is Bool), let number = value as? NSNumber else { return nil }
        return number.int64Value
    }

    private static func isExpectedReleaseURL(_ url: URL, expectedURL: String) -> Bool {
        guard url.absoluteString == expectedURL,
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme?.lowercased() == "https",
              parts.host?.lowercased() == "github.com",
              parts.port == nil || parts.port == 443,
              parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil else { return false }
        return true
    }

    private static func isAllowedRedirect(_ url: URL, expectedURL: String) -> Bool {
        if isExpectedReleaseURL(url, expectedURL: expectedURL) { return true }
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme?.lowercased() == "https",
              let host = parts.host?.lowercased(),
              ["release-assets.githubusercontent.com", "objects.githubusercontent.com"].contains(host),
              parts.port == nil || parts.port == 443,
              parts.user == nil, parts.password == nil, parts.fragment == nil,
              parts.percentEncodedPath.range(
                of: redirectAssetPathPattern,
                options: .regularExpression
              ) != nil else { return false }
        return true
    }

    private static func fileSize(_ url: URL) -> Int64 {
        let values = try? url.resourceValues(forKeys: [.fileSizeKey])
        return Int64(values?.fileSize ?? 0)
    }

    private static func sha256Hex(at url: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hasher = SHA256()
        while true {
            let chunk = try handle.read(upToCount: 1024 * 1024) ?? Data()
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private static func verifyPackage(
        at url: URL,
        expectedSize: Int64,
        expectedDigest: String
    ) -> String? {
        guard expectedSize > 0, expectedSize <= maxPackageBytes,
              expectedDigest.range(of: digestPattern, options: .regularExpression) != nil else {
            return "更新包信息不完整"
        }
        guard fileSize(url) == expectedSize else { return "安装包大小校验失败" }
        guard let actual = try? sha256Hex(at: url) else { return "安装包读取失败" }
        let expected = expectedDigest.dropFirst("sha256:".count).lowercased()
        guard actual == expected else { return "安装包 SHA-256 校验失败" }
        return nil
    }

    // MARK: - URLSessionDownloadDelegate

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        guard let activeSession = self.session, session === activeSession else {
            completionHandler(nil)
            return
        }
        guard state == "downloading", let url = request.url,
              Self.isAllowedRedirect(url, expectedURL: expectedURL) else {
            completionHandler(nil)
            task.cancel()
            fail("更新包下载被重定向到不受信任的地址")
            return
        }
        completionHandler(request)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didWriteData bytesWritten: Int64, totalBytesWritten: Int64,
                    totalBytesExpectedToWrite: Int64) {
        guard session === self.session, state == "downloading",
              download?.taskIdentifier == downloadTask.taskIdentifier else { return }
        if totalBytesWritten > Self.maxPackageBytes || totalBytesExpectedToWrite > Self.maxPackageBytes {
            downloadTask.cancel()
            fail("安装包下载超过大小上限")
            return
        }
        downloaded = totalBytesWritten
        total = expectedSize > 0 ? expectedSize : max(0, totalBytesExpectedToWrite)
        let now = Date()
        let elapsed = now.timeIntervalSince(lastTick)
        if elapsed >= 0.5 {
            speed = max(0, Int64(Double(totalBytesWritten - lastBytes) / elapsed))
            lastTick = now
            lastBytes = totalBytesWritten
        }
        if now.timeIntervalSince(lastPublish) >= 0.25 {
            lastPublish = now
            publish("downloading", tick: true)
        }
        if now.timeIntervalSince(lastStatePersist) >= 2 {
            lastStatePersist = now
            persistState()
        }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didFinishDownloadingTo location: URL) {
        guard session === self.session, state == "downloading",
              let current = download, current.taskIdentifier == downloadTask.taskIdentifier else { return }
        guard let response = downloadTask.response as? HTTPURLResponse,
              (200..<300).contains(response.statusCode),
              response.url.map({ Self.isAllowedRedirect($0, expectedURL: expectedURL) }) ?? false else {
            retryOrFail("服务器未能提供更新包")
            return
        }
        guard Self.fileSize(location) == expectedSize else {
            retryOrFail("安装包大小校验失败")
            return
        }
        let manager = FileManager.default
        guard let version = releaseInfo["version"] as? String,
              let target = packageURL(version: version, digest: expectedDigest) else {
            fail("无法访问本地存储")
            return
        }
        let folder = target.deletingLastPathComponent()
        do {
            try manager.createDirectory(at: folder, withIntermediateDirectories: true)
            if manager.fileExists(atPath: target.path) { try manager.removeItem(at: target) }
            try manager.moveItem(at: location, to: target)
            Self.excludeFromBackup(target)
        } catch {
            fail("安装包保存失败")
            return
        }
        download = nil
        resumeData = nil
        removeResumeData()
        savedFile = target
        savedFileName = target.lastPathComponent
        cleanPackageFiles(except: target.path)
        downloaded = expectedSize
        total = expectedSize
        speed = 0
        busy = true
        state = "verifying"
        message = "正在校验安装包"
        persistState()
        publish("downloading")

        let size = expectedSize
        let digest = expectedDigest
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let failure = Self.verifyPackage(at: target, expectedSize: size, expectedDigest: digest)
            DispatchQueue.main.async {
                guard let self = self, self.state == "verifying", self.savedFile == target else { return }
                if let failure = failure {
                    try? FileManager.default.removeItem(at: target)
                    self.savedFile = nil
                    self.savedFileName = nil
                    self.downloaded = 0
                    self.total = self.expectedSize
                    self.fail(failure + "，请重新下载")
                    return
                }
                self.busy = false
                self.state = "ready"
                self.message = ""
                self.persistState()
                self.publish("ready")
            }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard session === self.session, state == "downloading",
              download?.taskIdentifier == task.taskIdentifier,
              let error = error else { return }
        if let data = (error as NSError).userInfo[NSURLSessionDownloadTaskResumeData] as? Data {
            resumeData = data
            persistResumeData()
        }
        retryOrFail("下载连接中断")
    }
}
