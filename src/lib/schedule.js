// When a property's automatic run is due. Shared by the background worker
// (which starts runs) and the side panel (which shows "Auto-run in 1h").
//
// Each property keeps its own record:
//   autoArmedAt   when auto-run was last turned on (ms)
//   lastAutoDay   local day of its last automatic run, as dayKey()
// and settings.schedule.timeSetAt records when the start time last changed.
//
// A day's run time counts only if it comes after the property was armed and
// after the time was last changed. So turning auto-run on at 10:00 for 11:00
// runs today at 11:00, while turning it on at 12:00 for 11:00 waits until
// tomorrow: switching on never fires straight away for a time already gone.

export const dayKey = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

/** Today's (or the given day's) run time as a Date. */
export function slotOn(settings, day) {
  const [h, m] = String(settings.schedule.time).split(':').map(Number);
  const at = new Date(day); at.setHours(h || 0, m || 0, 0, 0);
  return at;
}

/** Earliest moment a run time may count for this property. */
function armedAt(settings, project) {
  return Math.max(project?.autoArmedAt || 0, settings.schedule.timeSetAt || 0);
}

/** Day of this property's last automatic run. Properties set up before
 *  per-property records fall back to the old shared record. */
function lastDay(project, sched) {
  if (project?.lastAutoDay) return project.lastAutoDay;
  return project?.autoArmedAt == null ? sched?.lastRunDay : undefined;
}

/** Should this property's automatic run start now? Catches up after sleep. */
export function dueFor(settings, project, sched, now = new Date()) {
  if (!settings.schedule.enabled || !project?.autoRunOn) return false;
  const at = slotOn(settings, now);
  if (now < at) return false;
  if (now - at > settings.schedule.catchUpHours * 3600e3) return false;
  if (at.getTime() < armedAt(settings, project)) return false;
  return lastDay(project, sched) !== dayKey(now);
}

/** When this property's next automatic run will start (ms), or null if off. */
export function nextAutoAt(settings, project, sched, now = new Date()) {
  if (!settings.schedule.enabled || !project?.autoRunOn) return null;
  const at = slotOn(settings, now);
  const missed = now - at > settings.schedule.catchUpHours * 3600e3;
  if (at.getTime() < armedAt(settings, project) || lastDay(project, sched) === dayKey(now) || missed) at.setDate(at.getDate() + 1);
  // Today's time has passed but it's still due: it starts at the next check.
  return Math.max(at.getTime(), now.getTime());
}
