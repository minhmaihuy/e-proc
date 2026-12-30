# Ghi hình và bảo vệ bài làm trong Exam và Practice

## Phạm vi và tiêu chí nghiệm thu

Áp dụng cho cả bài thi thường và bài thực hành. Superadmin cấp quyền theo tenant. Tenant admin chọn một trong ba chế độ cho từng batch. Backend kiểm tra lại quyền, thời hạn lưu S3, JWT, phiên đang hoạt động và quan hệ student với batch. Các thay đổi này dùng schema hiện tại, không di chuyển dữ liệu. Giám sát trực tiếp WebRTC vẫn chỉ áp dụng cho Exam.

| Chế độ | Trước khi làm bài | Khi kết thúc |
| --- | --- | --- |
| none | Không yêu cầu chia sẻ | Nộp theo quy trình hiện có |
| local | Chọn thư mục có quyền ghi và chia sẻ toàn bộ màn hình | Đợi ghi và đóng ZIP mã hóa AES-256 cho từng WebM. Giám thị nhận tệp riêng và lấy mật khẩu trong Results |
| s3 | Bucket phải được cấu hình và người thi chia sẻ toàn bộ màn hình | Gửi tuần tự, kiểm tra HEAD, xác nhận danh sách phần liên tục trước khi nộp thủ công |

1. Dùng một MediaRecorder mới cho mỗi phần khoảng 5 phút trên cùng MediaStream. Đợi sự kiện dữ liệu cuối và stop. Từng phần WebM phải phát độc lập, kể cả phần ngắn cuối bài. Không dùng các timeslice giữa một WebM làm video độc lập.
2. Khi tải lại, GET /api/student/exam/questions và GET /api/student/practice trả recording gồm mode, nextPartIndex, finalized và password chỉ cho Local. Giao diện ẩn đề đến khi người thi chia sẻ lại hoặc xác nhận nộp nếu đã chốt video. Đồng hồ tiếp tục chạy. Không lưu mật khẩu vào localStorage. Thư mục Local cần chọn lại. Thêm mã ngẫu nhiên vào tên ZIP để các lần khởi động không ghi đè nhau.
3. Với S3, server chỉ ký PUT trong 15 phút cho phần tiếp theo từ 0 đến 1000. Không ký checksum của body rỗng. Trình duyệt gửi WebM thẳng tới S3. Server dùng HEAD để ghi kích thước thực lớn hơn 0. Nếu mất phản hồi complete, gọi lại complete, giữ nguyên object. Finalize yêu cầu dãy từ 0 tới finalPartIndex, cập nhật cờ cuối và ghi usage một lần. Results phát từng phần qua GET ký 5 phút. Mở lại hộp thoại nếu URL hết hạn.
4. Trước khi nộp, gửi câu trả lời mới nhất. Không cho sửa bài trong lúc chờ ghi hoặc thử lại. Khi ghi lỗi, hiển thị cảnh báo và giữ hàng đợi trong RAM. Thử lại từ phần lỗi. Khi khóa hoặc hết giờ, server vẫn đóng bài và cho phép bổ sung S3 còn thiếu trong 15 phút sau submitted_at với JWT hợp lệ. Không mở lại câu trả lời. Practice chỉ chấm theo practice_submissions.
5. Không xác nhận thành công nếu trình ghi trả dữ liệu rỗng. Đóng tab, mất điện hoặc tải lại có thể mất dữ liệu chưa ghi. Chỉ các phần đã xác nhận mới có thể khôi phục. Danh sách liên tục không chứng minh màn hình đã được ghi liên tục. Local không chứng minh học viên đã chuyển đủ tệp. Không tự sửa video cũ bị thiếu header.

## Kiểm soát nhập liệu và giám sát

- Chặn copy, cut, paste, beforeinput dạng dán, trích dẫn, thả, yank và cắt. Phím tắt macOS, Windows, menu và bàn phím ảo cùng đi qua lớp capture nếu trình duyệt phát sự kiện có thể hủy. Không cấm IME, bàn phím hỗ trợ tiếp cận hoặc nhập văn bản thông thường.
- Cả hai trang dùng Monaco. Giữ phát hiện một lần chèn từ 300 ký tự theo chính sách suspicious_paste hiện hành. Bỏ qua đồng bộ đáp án khi chuyển câu. Chèn nhanh nhiều lần trong 2,5 giây chỉ ghi nhận để rà soát. Không kết luận gian lận từ tốc độ gõ.
- Trong fullscreen, chiều rộng tài liệu giảm hơn 80 px qua hai lần đo cách nhau 1,5 giây tạo một extension_panel cho mỗi lần mở. Iframe extension hiển thị ít nhất 160 × 120 px qua hai lần đo tạo extension_overlay chỉ để rà soát. Không thu URL hoặc nội dung iframe. Tách các sự kiện chỉ rà soát khỏi bộ đếm khóa. Results hiển thị giờ và thời gian sau khi bắt đầu để đối chiếu video. Khoảng này không phải vị trí phát chính xác sau gián đoạn.
- Dừng chia sẻ tạo recording_stopped ngay cả trong khoảng chờ của vi phạm khác. Server xử lý khóa ngay lần đầu. Không suy đoán người dùng gian lận khi chỉ có lỗi ghi đĩa.
- Web không thể tắt extension, kiểm soát toàn bộ hệ điều hành hoặc nhận biết mọi thao tác giả lập gõ. Phòng thi quản lý thiết bị cần dùng hồ sơ Chrome/Edge riêng, áp dụng chính sách ExtensionSettings mặc định chặn cài đặt, rà soát ngoại lệ bắt buộc, xác nhận chính sách thực tế trước thi và hạn chế chuyển hồ sơ qua quản lý thiết bị. Nếu dùng Safe Exam Browser, thử nghiệm riêng khả năng chia sẻ toàn màn hình, chọn thư mục, fullscreen và tương thích Monaco trên từng hệ điều hành trước khi cho thi. Chưa có xác thực SEB trong bản này.

## Kiểm thử

Chạy npm run test:tenant, docs:check, type-check client, Vitest và build sạch. Test HTTP dùng SQLite, SDK ký thật với khóa giả, giả lập HEAD và policy. Kiểm tra thủ công trên máy thi bằng bài dài trên 10 phút, phát riêng ba phần, tải lại sau một phần đã xác nhận, thử mất mạng, lỗi ghi, hết giờ, dừng chia sẻ, gõ tiếng Việt và phím macOS. Đối chiếu bucket thật, quyền GetObject và PutObject, CORS đúng origin, lifecycle và trạng thái Results trước triển khai.

## Phương án Google Drive chưa kích hoạt

Đề xuất bổ sung một đích lưu tùy chọn theo tenant sau khi xác định tài khoản và chính sách dữ liệu. Với My Drive cá nhân dùng OAuth của chủ tài khoản, ưu tiên scope drive.file với thư mục ứng dụng tạo. Với Google Workspace dùng Shared Drive do tổ chức sở hữu và cấp quyền thư mục cho danh tính dịch vụ. Service account không có dung lượng cá nhân. Không cấp token dài hạn cho máy thi.

Thiết kế bước tiếp theo cần upload có thể tiếp tục, xác nhận fileId và kích thước phía server, ánh xạ từng phần theo tenant và lượt thi, chống gửi trùng, kiểm tra quota, thu hồi quyền, xóa theo thời hạn và phát lại có xác thực. Không chia sẻ công khai. Với 600 kbps, một giờ xấp xỉ 270 MB mỗi người trước overhead. Kiểm tra tải đồng thời trước khi bật.

[Shared drives](https://developers.google.com/workspace/drive/api/guides/about-shareddrives) · [OAuth](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) · [Resumable uploads](https://developers.google.com/workspace/drive/api/guides/manage-uploads)
