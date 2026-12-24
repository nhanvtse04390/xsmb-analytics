const {
  getVNDateParts,
  loadDraws,
  loadConfig,
  syncLotteryData
} = require('./fetcher');
const { analyticsCache } = require('./analytics');

class AutoSyncScheduler {
  constructor(onSyncCompleted) {
    this.onSyncCompleted = onSyncCompleted;
    this.isSyncing = false;
    this.lastTriggeredDateKey = null;
    this.retryTimer = null;
    this.retryCount = 0;
    this.intervalId = null;
  }

  async start() {
    // Initial check on server startup
    await this.startupBootstrap();

    // Check schedule every 20 seconds in Asia/Ho_Chi_Minh timezone
    this.intervalId = setInterval(() => {
      this.tick().catch((err) => {
        console.error('[Scheduler] Tick error:', err.message);
      });
    }, 20000);
  }

  stop() {
    if (this.intervalId) clearInterval(this.intervalId);
    if (this.retryTimer) clearTimeout(this.retryTimer);
  }

  async startupBootstrap() {
    const draws = await loadDraws();
    const nowVN = getVNDateParts();

    if (draws.length === 0) {
      console.log('[Scheduler] CSDL trống -> Tự động khởi tạo dữ liệu lịch sử & kết quả mới nhất...');
      await this.executeSync('startup-init', true);
      return;
    }

    const latestDate = draws[draws.length - 1].date;
    // XSMB draws finish around 18:30 VN time. If current VN time >= 18:40 and today's result is missing, auto-catchup!
    const afterDrawTime = nowVN.hour > 18 || (nowVN.hour === 18 && nowVN.minute >= 40);
    if (latestDate < nowVN.dateStr && afterDrawTime) {
      console.log(`[Scheduler] Phát hiện thiếu kết quả ngày ${nowVN.dateStr} -> Tự động cập nhật bù...`);
      await this.executeSync('startup-catchup', false);
    }
  }

  async tick() {
    if (this.isSyncing) return;
    const config = await loadConfig();
    if (!config.autoSyncEnabled) return;

    const nowVN = getVNDateParts();
    const scheduleKey = `${nowVN.dateStr}_${config.syncHour}:${config.syncMinute}`;

    // Trigger when VN clock reaches configured HH:MM (within the minute window)
    if (
      nowVN.hour === config.syncHour &&
      nowVN.minute === config.syncMinute &&
      this.lastTriggeredDateKey !== scheduleKey
    ) {
      this.lastTriggeredDateKey = scheduleKey;
      this.retryCount = 0;
      console.log(
        `[Scheduler] Đúng ${String(config.syncHour).padStart(2, '0')}:${String(
          config.syncMinute
        ).padStart(2, '0')} (${nowVN.dateStr}) -> Bắt đầu tự động lấy kết quả XSMB & tổng hợp dự đoán...`
      );
      const res = await this.executeSync('scheduled-daily', false);

      // If today's result hasn't appeared on upstream yet, schedule automatic retry every 10 minutes (up to 6 times)
      if (res && res.latestDate !== nowVN.dateStr) {
        this.scheduleRetry(nowVN.dateStr);
      }
    }
  }

  scheduleRetry(expectedDateStr) {
    if (this.retryCount >= 6) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);

    this.retryCount++;
    const delayMs = 10 * 60 * 1000; // 10 minutes
    console.log(
      `[Scheduler] Chưa thấy kết quả ngày ${expectedDateStr}, sẽ thử lại lần ${this.retryCount}/6 sau 10 phút...`
    );

    this.retryTimer = setTimeout(async () => {
      const res = await this.executeSync(`scheduled-retry-${this.retryCount}`, false);
      if (res && res.latestDate !== expectedDateStr) {
        this.scheduleRetry(expectedDateStr);
      }
    }, delayMs);
  }

  async executeSync(trigger = 'manual', forceBackfill = false) {
    if (this.isSyncing) {
      return { ok: false, message: 'Hệ thống đang đồng bộ dữ liệu, vui lòng đợi giây lát...' };
    }
    this.isSyncing = true;
    try {
      const result = await syncLotteryData({ trigger, forceBackfill });
      analyticsCache.clear();
      if (typeof this.onSyncCompleted === 'function') {
        this.onSyncCompleted(result);
      }
      return result;
    } finally {
      this.isSyncing = false;
    }
  }

  async getStatus() {
    const config = await loadConfig();
    const nowVN = getVNDateParts();

    // Calculate seconds remaining until next scheduled sync in VN timezone
    const nowSecOfDay = nowVN.hour * 3600 + nowVN.minute * 60 + nowVN.second;
    const targetSecOfDay = config.syncHour * 3600 + config.syncMinute * 60;
    let secondsUntilNext = targetSecOfDay - nowSecOfDay;
    let isToday = true;
    if (secondsUntilNext <= 0) {
      secondsUntilNext += 86400;
      isToday = false;
    }

    return {
      isSyncing: this.isSyncing,
      vnNow: `${nowVN.dateStr} ${nowVN.timeStr}`,
      vnDate: nowVN.dateStr,
      vnTime: nowVN.timeStr,
      config,
      nextSyncLabel: `${String(config.syncHour).padStart(2, '0')}:${String(
        config.syncMinute
      ).padStart(2, '0')} (${isToday ? 'Hôm nay' : 'Ngày mai'})`,
      secondsUntilNext
    };
  }
}

module.exports = { AutoSyncScheduler };
