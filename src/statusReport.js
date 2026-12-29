import { refreshAgents } from './agents.js';
import { alerts } from './alerts.js';
import { fuelReport } from './fuelReport.js';
import { rotationOutlook } from './rotationConfig.js';
import { alertTexts, forecastLine, limitName, questionReason } from './texts.js';
import { updateNews } from './updates.js';
import { when } from './when.js';

/**
 * What the status line and the plugin show, for any program to show its own way: every account's use, how
 * long all of them last, and what the person should be told. Read from the last readings; `bringUpToDate`
 * makes them new. It holds no token and no email.
 */
const limit = (name, { used, resets }) => ({ limit: name, used: Math.round(used * 10) / 10, resets: resets ?? null });

function claudeAccount({ name, active, refused, full, week, fiveHour, models, offers, loginEndsAt, readAt, problem }, ranked) {
  const reason = refused ?? (full ? 'full' : ranked?.reason === 'login' ? 'login-ending' : null);
  return {
    agent: 'Claude',
    name,
    active,
    usable: reason === null,
    reason,
    limits: [
      ...(week ? [limit('weekly', week)] : []),
      ...(fiveHour ? [limit('5-hour', fiveHour)] : []),
      ...models.map((model) => limit(model.name, model)),
    ],
    offers,
    loginEndsAt,
    readAt,
    problem,
  };
}

function agentAccount({ name, windows = [], allowed, freeResets, readAt, problem }, now) {
  const limits = windows.map((window) => {
    // An unused limit starts with the next use, so its reset is not a date yet.
    const over = window.resets !== null && window.resets <= now;
    const label = `${window.limit ? `${window.limit} ` : ''}${limitName(window.minutes)}`;
    return limit(label, { used: over ? 0 : window.used, resets: over || window.used === 0 ? null : window.resets });
  });
  const reason = limits.length === 0 ? 'not-read' : allowed === false ? 'full' : null;
  return {
    agent: name,
    name: null,
    active: true,
    usable: reason === null,
    reason,
    limits,
    offers: freeResets?.count > 0 ? [{ kind: 'free-reset', count: freeResets.count, until: freeResets.firstEnds ?? null }] : [],
    loginEndsAt: null,
    readAt: readAt ?? null,
    problem: problem ?? null,
  };
}

/**
 * What the person should be told now, the most pressing first, each `{ kind, level, account, text }`:
 * `level` is `urgent` (nothing works, or soon), `warn` or `info`.
 */
export function warningsOf(paths, now = Math.floor(Date.now() / 1000)) {
  const { question, hold, logins, offers, moved } = alertTexts(alerts(paths, now * 1000));
  const news = updateNews(paths, now * 1000);
  return [
    ...(question ? [{ kind: 'question', level: 'urgent', account: question.name, text: `${questionReason(question, now)} Ask the person which account to use.` }] : []),
    ...(hold ? [{ kind: 'no-quota', level: 'urgent', account: null, text: hold.text }] : []),
    ...logins
      .map(({ name, level, lane, text }) => ({ kind: lane ? 'lane-login' : 'login', level: level === 'warn' ? 'warn' : 'urgent', account: name, text }))
      .sort((a, b) => (b.level === 'urgent') - (a.level === 'urgent')),
    ...offers.map(({ account, text }) => ({ kind: 'free-reset', level: 'warn', account, text })),
    ...(moved ? [{ kind: 'switched', level: 'info', account: moved.to, text: moved.text }] : []),
    ...(news ? [{ kind: 'update', level: 'info', account: null, text: news }] : []),
  ];
}

/** `agents: false` leaves out the other agents, whose programs would have to be started. */
export async function statusReport(paths, { now = Math.floor(Date.now() / 1000), agents = true } = {}) {
  const others = agents ? await refreshAgents(paths) : [];
  const outlook = rotationOutlook(paths, now);
  const claude = fuelReport(paths, { now }).accounts.map((account) =>
    claudeAccount(account, outlook?.accounts.find(({ name }) => name === account.name)),
  );
  const live = claude.find(({ active }) => active);
  const forecast = outlook?.forecast ?? null;
  const [first] = live?.limits ?? [];
  const use = live ? `${live.name}${first ? `: ${first.limit} ${Math.round(first.used)}%, resets ${when(first.resets)}` : ''}.` : null;
  return {
    summary: [use, forecastLine(forecast)].filter(Boolean).join(' ') || 'No account has been read yet.',
    accounts: [...claude, ...others.map((other) => agentAccount(other, now))],
    pace: forecast?.rate > 0 ? { using: forecast.rate, lasts: forecast.allowed, stopsAt: forecast.runsOutAt, backAt: forecast.resumesAt } : null,
    warnings: warningsOf(paths, now),
  };
}
