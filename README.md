# Bot Minecraft

Web điều khiển bot Minecraft (Mineflayer), người dùng đăng nhập Google (Firebase) và tự viết script JavaScript cho bot. Dữ liệu lưu trên Disk 1GB.

## Cài Firebase
1. Firebase Console → tạo project → Authentication → bật **Google**; thêm domain Render vào *Authorized domains*.
2. Project settings → General → Web app → copy config → biến `FIREBASE_WEB_CONFIG` (JSON một dòng).
3. Project settings → Service accounts → Generate key → dán toàn bộ JSON vào `FIREBASE_SERVICE_ACCOUNT`.

## Deploy Render
New → Blueprint (dùng `render.yaml`) hoặc Web Service: Build `npm install`, Start `npm start`.
Thêm Disk: mount `/data`, 1GB; đặt `DATA_DIR=/data` và 2 biến Firebase ở trên.

## Script người dùng
Có sẵn: `bot`, `log()`, `sleep(ms)`, `goals`, `Movements`, `setTimeout/setInterval`.
> Lưu ý: `vm` của Node không phải sandbox an toàn tuyệt đối; nên giới hạn người dùng tin cậy hoặc chạy bot trong worker/container riêng nếu mở công khai.
