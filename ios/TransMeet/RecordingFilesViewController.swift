import UIKit

@MainActor
final class RecordingFilesViewController: UITableViewController {
    private var files: [URL]
    init(folder: URL, excluding openFile: URL?) throws {
        let fm = FileManager.default
        let entries = fm.enumerator(at: folder, includingPropertiesForKeys: [.fileSizeKey, .creationDateKey],
                                    options: [.skipsHiddenFiles])
        files = (entries?.allObjects as? [URL] ?? []).filter { $0.pathExtension == "wav" && $0 != openFile }
            .sorted { $0.lastPathComponent > $1.lastPathComponent }
        super.init(style: .insetGrouped)
        title = "기기에 저장된 녹음"
        navigationItem.rightBarButtonItem = UIBarButtonItem(barButtonSystemItem: .done, target: self, action: #selector(closeList))
        if files.isEmpty {
            let label = UILabel(); label.textAlignment = .center; label.numberOfLines = 0
            label.text = openFile == nil ? "아이폰에 저장된 녹음이 없습니다." : "일시정지하면 파일을 내보낼 수 있습니다."
            tableView.backgroundView = label
        }
    }
    required init?(coder: NSCoder) { fatalError("Use init(folder:excluding:)") }
    @objc private func closeList() { dismiss(animated: true) }
    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { files.count }
    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = UITableViewCell(style: .subtitle, reuseIdentifier: nil)
        let url = files[indexPath.row]
        let info = try? url.resourceValues(forKeys: [.creationDateKey, .fileSizeKey])
        cell.textLabel?.text = info?.creationDate?.formatted(date: .abbreviated, time: .standard) ?? url.lastPathComponent
        cell.detailTextLabel?.text = ByteCountFormatter.string(fromByteCount: Int64(info?.fileSize ?? 0), countStyle: .file)
        cell.accessoryView = UIImageView(image: UIImage(systemName: "square.and.arrow.up"))
        return cell
    }
    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let sheet = UIActivityViewController(activityItems: [files[indexPath.row]], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = tableView.cellForRow(at: indexPath)
        present(sheet, animated: true)
    }
    override func tableView(_ tableView: UITableView, commit style: UITableViewCell.EditingStyle, forRowAt indexPath: IndexPath) {
        guard style == .delete else { return }
        do {
            try FileManager.default.removeItem(at: files[indexPath.row]); files.remove(at: indexPath.row)
            tableView.deleteRows(at: [indexPath], with: .automatic)
        } catch {
            let notice = UIAlertController(title: "삭제할 수 없습니다", message: error.localizedDescription, preferredStyle: .alert)
            notice.addAction(UIAlertAction(title: "확인", style: .default)); present(notice, animated: true)
        }
    }
}
