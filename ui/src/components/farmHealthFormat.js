// Time formats shared by FarmHealthPage.jsx and its sections (HZ-1046 moved
// dayTime here so FarmHealthAgentModels.jsx needs no import back from the page).

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// "22 Nov, 10:42 UTC", or null for a missing or bad time.
export function dayTime(iso, comma = ',') {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return null
  const d = new Date(ms)
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${comma} ${d.toISOString().slice(11, 16)} UTC`
}
