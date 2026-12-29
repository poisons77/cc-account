import { switchIfDue } from './autoSwitch.js';
import { autoConnectDue, laneTokens } from './connectors.js';
import { renewAhead } from './lanes.js';
import { publishOutlook } from './outlook.js';
import { startMails } from './resetMail.js';
import { updateDue } from './updates.js';
import { hasLanes, refreshUsage } from './usage.js';
import { wake } from './wake.js';

/**
 * What cc-account does on its own while anything uses it, started from the plugin's minute poll and from
 * a program connected over MCP alike, so neither needs the other.
 */

/** Once a minute: start whatever is due, each in a detached process with its own throttle. Waits on nothing. */
export function minuteRound(paths) {
  for (const { name, server } of laneTokens(paths)) renewAhead(paths, name, server);
  autoConnectDue(paths);
  if (hasLanes(paths)) wake(paths);
  startMails(paths);
  updateDue(paths);
}

/** Before an answer: new readings, the switch they ask for, the outlook after it, and the mails due. */
export async function bringUpToDate(paths) {
  await refreshUsage(paths);
  try {
    switchIfDue(paths);
    publishOutlook(paths);
  } catch {
    // The answer is owed whether or not a switch could be made; the next question tries it again.
  }
  startMails(paths);
}
