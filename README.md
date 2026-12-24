# XSMB Analytics & Probabilistic Predictor

Trang web thống kê kết quả **Xổ Số Kiến Thiết Miền Bắc (XSMB)** và dự đoán xác suất cho kỳ quay ngày tiếp theo, tích hợp bộ hẹn giờ tự động lấy kết quả và tổng hợp lại vào **20:00 tối hàng ngày** (múi giờ Việt Nam `GMT+7`).

## 1. Cách khởi chạy nhanh

- **Cách 1 (Nhấp đúp chuột trên Windows):** Chạy file `start.bat` trong thư mục dự án — hệ thống sẽ khởi động máy chủ và tự mở trình duyệt tại `http://localhost:3000`.
- **Cách 2 (Dòng lệnh Terminal / CMD / PowerShell):**
  ```bash
  node server.js
  ```
  Sau đó mở trình duyệt truy cập: `http://localhost:3000`

## 2. Cơ chế tự động cập nhật dữ liệu lúc 20:00 hàng ngày

- **Tự động khi máy chủ đang chạy (`src/scheduler.js`):**
  - Mặc định đúng **20:00** mỗi tối (có thể đổi giờ bất kỳ ngay trên giao diện web ở nút `⏰ Tự động 20:00`), hệ thống tự động kết nối nguồn dữ liệu trực tiếp (`xskt.com.vn` RSS + kho lưu trữ lịch sử GitHub), lưu kết quả mới vào `data/xsmb_draws.json`, xóa bộ đệm và tính toán lại toàn bộ xác suất dự đoán cho ngày kế tiếp.
  - Nếu lúc 20:00 nguồn cấp chưa đăng kết quả mới, hệ thống tự động thử lại mỗi 10 phút (tối đa 6 lần).
  - Nếu trang web đang mở trên trình duyệt, giao diện sẽ **tự động làm mới theo thời gian thực** (qua Server-Sent Events `/api/events`) ngay khi cập nhật xong.
  - **Tự động bù dữ liệu khi bật máy:** Nếu máy tính tắt lúc 20:00 và bạn mở lại sau giờ quay (sau 18:40) hoặc sáng hôm sau, hệ thống sẽ tự động phát hiện thiếu kỳ quay mới nhất và đồng bộ bù ngay lập tức.
- **Chạy đồng bộ độc lập qua CLI (nếu muốn gắn vào Windows Task Scheduler):**
  ```bash
  node server.js --sync-only
  ```

## 4. Hướng dẫn Deploy miễn phí lên Vercel (Free Hobby Plan)

Dự án đã được cấu hình sẵn `vercel.json`, Serverless Function `api/index.js`, dữ liệu gốc `data/xsmb_draws.json` và **2 lớp tự động cập nhật lúc 20:00 tối (13:00 UTC)** hoàn toàn miễn phí mà không cần mua Database ngoài:

### Cách A: Deploy qua GitHub + Vercel Web (Khuyên dùng — Tự động lưu vĩnh viễn dữ liệu lúc 20:00)
1. Tạo 1 repository mới trên [GitHub](https://github.com/new) (ví dụ: `xsmb-analytics`).
2. Chạy lệnh đẩy code trong thư mục này lên GitHub:
   ```bash
   git remote add origin https://github.com/<TEN_GITHUB_CUA_BAN>/xsmb-analytics.git
   git branch -M main
   git push -u origin main
   ```
3. Truy cập [vercel.com/new](https://vercel.com/new) → Đăng nhập bằng GitHub → Chọn repo `xsmb-analytics` → Nhấn **Deploy** (không cần chỉnh bất kỳ thông số nào).
4. **Cơ chế tự động 20:00 trên Cloud:**
   - Workflow `.github/workflows/daily-xsmb-sync.yml` sẽ tự chạy lúc **20:00 giờ Việt Nam** mỗi ngày để cào kết quả mới, lưu vào `data/xsmb_draws.json` trên GitHub và kích hoạt Vercel cập nhật tự động.
   - Song song đó, **Vercel Cron** (`vercel.json` -> `/api/cron` lúc `0 13 * * *`) và cơ chế **Auto-Fetch Serverless** đảm bảo bất kỳ lúc nào mở web sau giờ quay thưởng đều luôn có kết quả mới nhất.

### Cách B: Deploy trực tiếp bằng 1 lệnh từ máy tính (Không cần GitHub)
Mở CMD hoặc PowerShell tại thư mục dự án và chạy:
```bash
npx vercel --prod
```
*(Lần đầu chạy sẽ mở trình duyệt để bạn đăng nhập tài khoản Vercel miễn phí, sau đó nhấn Enter liên tục để nhận link `https://ten-du-an.vercel.app` ngay lập tức).*

## 5. Các phương pháp xác suất thống kê tích hợp

1. **Xích Markov Bậc 1 — Bạc nhớ xác suất (27%):** Tính xác suất chuyển tiếp có điều kiện `P(Số j ngày t+1 | Tập số về ngày t)` có làm mượt Bayes trên hơn 500 kỳ mở thưởng.
2. **Tần suất trọng số mũ EWMA (26%):** Đo lường phong độ xuất hiện gần đây với hệ số suy giảm theo thời gian (`λ = 0.955^Δt`).
3. **Phân tích chu kỳ & Lô Gan (24%):** Tính chu kỳ lặp trung bình, độ lệch chuẩn và ngưỡng gan cực đại lịch sử của từng số `00–99`.
4. **Tương quan Thứ trong tuần (13%):** Thống kê xác suất riêng theo từng Thứ mở thưởng.
5. **Phân phối Đầu - Đuôi, Cầu lộn đối xứng & Dự đoán Đặc Biệt (10%):** Gợi ý cặp Song Thủ `AB - BA`, Chạm Đề, Tổng Đề và dàn 12 số Giải Đặc Biệt kèm **Kiểm định thực tế Walk-Forward 15 kỳ gần nhất**.
