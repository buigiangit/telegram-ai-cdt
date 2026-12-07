# Thư Ký CDT

Bot Telegram phân tích hợp đồng perpetual USDT trên BingX. Vàng dùng hợp đồng tương lai GC=F từ Yahoo Finance. Kết quả phân tích hiển thị nguồn và thời điểm đóng nến theo giờ Việt Nam.

## Chạy

Yêu cầu Node.js 22 trở lên.

\`\`\`sh
npm ci
npm test
npm start
\`\`\`

| Biến | Mục đích |
| --- | --- |
| \`BOT_TOKEN\` | Token Telegram, bắt buộc. |
| \`OPENAI_API_KEY\` | Khóa OpenAI, bắt buộc. |
| \`AI_MODEL\` | Mặc định \`gpt-4.1-mini\`. |
| \`GROUP_ID\` | ID nhóm được phép. Nếu để trống, bot chấp nhận tin nhắn từ mọi chat Telegram mà bot nhận được. |
| \`ADMIN_IDS\` | ID tài khoản Telegram được phép dùng \`/on\`, \`/off\`, \`/ai_on\`, \`/ai_off\`, phân cách bằng dấu phẩy. |
| \`MEMORY_ENABLED\` | Đặt \`true\` để bật bộ nhớ PostgreSQL cùng \`DATABASE_URL\`. |
| \`DATABASE_URL\` | Chuỗi kết nối PostgreSQL. Dùng chứng chỉ hợp lệ. |
| \`DATABASE_TLS_INSECURE\` | Đặt \`true\` nếu hệ thống PostgreSQL hiện có cần bỏ xác minh chứng chỉ TLS. |
| \`PORT\` | Mặc định \`3001\`. |

Thử gọi \`Thư Ký xem BTCUSDT scalp\`, mention username bot hoặc trả lời một tin bot đã gửi. Tên gọi bằng văn bản thường chỉ hoạt động nếu Telegram chuyển tin nhắn nhóm tới bot. Có thể dùng mention hoặc trả lời bot khi Privacy Mode đang bật.

## Cách bot lập kèo

Bot bỏ qua nến chưa đóng và trả Chờ khi dữ liệu thiếu hoặc cũ. Giá mục tiêu và SL dựa trên hỗ trợ, kháng cự và ATR. R:R được tính tại đầu bất lợi của vùng Entry, với ngưỡng tối thiểu 1,5 trước phí và trượt giá. OpenAI viết nhận định ngắn. Các trường hướng, Entry, SL, TP và R:R do mã nguồn định dạng.

Bộ nhớ giữ tối đa 10 lượt hỏi đáp gần nhất theo từng người trong từng nhóm. \`/forgetme\` xóa bản ghi trong PostgreSQL của bot. Các lượt có bộ nhớ có thể được gửi tới OpenAI cùng câu hỏi hiện tại để tạo câu trả lời.

\`/health\` trả HTTP 503 trong thời gian khởi tạo hoặc dừng bot, và HTTP 200 sau khi Telegram xác nhận danh tính bot trong quá trình khởi động. Endpoint này không kiểm tra liên tục BingX, Yahoo Finance hoặc PostgreSQL.
