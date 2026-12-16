export function boardMeterView(stats, settings) {
  const dailyCap = Math.max(1, Number(settings.dailyCap) || 1);
  const dayPlays = Math.max(0, Number(stats.dayPlays) || 0);
  const available = Math.max(0, Number(stats.available) || 0);
  // The API reports a nonnegative balance plus the credit shortfall separately.
  const balance = (Number(stats.balance) || 0) - (Number(stats.overCredit) || 0);
  const balanceText = balance < 0 ? `−${Math.abs(balance)}` : String(balance);
  const dailyOver = dayPlays > dailyCap || !!stats.dailyOver;
  const hasAlert = dailyOver || !!stats.weeklyOver || !!stats.overCredit;
  const degrees = Math.round(Math.min(dayPlays / dailyCap, 1) * 360);
  const label = `Rocket League credit balance: ${balanceText} ${Math.abs(balance) === 1 ? 'game' : 'games'}. ${available} playable ${available === 1 ? 'game' : 'games'} available today. Daily play: ${dayPlays} of ${dailyCap} games logged${dailyOver ? ', over the daily cap' : ''}. Open tracker.`;
  const tooltip = `${balanceText} credit balance · ${available} playable today · ring: ${dayPlays} / ${dailyCap} games logged today${hasAlert ? ' · logged beyond a limit' : ''}`;
  return { balance, balanceText, available, degrees, dailyOver, hasAlert, label, tooltip };
}
