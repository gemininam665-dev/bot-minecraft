# Bot Minecraft (Java & Bedrock)

Nền tảng web điều khiển tối đa 3 bot Minecraft (hỗ trợ cả **Java** và **Bedrock**) theo thời gian thực, lưu trữ bằng Cloud Firestore và đăng nhập Google (Firebase).

## Biến môi trường bắt buộc
- `FIREBASE_WEB_CONFIG`: JSON cấu hình Firebase Web App.
- `FIREBASE_SERVICE_ACCOUNT`: JSON Service Account từ Firebase Console.

## Biến môi trường tùy chọn
- `VN_PROXY_URL`: Proxy hỗ trợ Wake/Status API (định dạng `IP:PORT:USER:PASS` hoặc `socks5://...`).
- `DEFAULT_TARGET_HOST`, `DEFAULT_TARGET_PORT`: Địa chỉ mặc định nếu muốn quét sẵn proxy.
- `WAKE_MC_VERSION`: Phiên bản Minecraft cho WakeBot (mặc định `1.21.4`).
- `REQUIRE_GEYSER_READY`: Đặt `false` nếu không cần chờ Geyser trước khi báo online.
- `USER_QUOTA_MB`: Dung lượng script tối đa mỗi người dùng (mặc định `50`).

## Deploy trên Render
- Build command: `npm install`
- Start command: `npm start`
- Thêm domain Render vào **Firebase Authentication → Authorized domains**.
