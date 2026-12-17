import {Members} from './members.mjs';

// A stale link must never become a standalone invitation or revive a removed tailnet member.
export function googleMembership(emails, tailscale, config = '') {
  const members = new Map([...emails].map(email => [email, null]));
  const links = new Map();
  for (const pair of config ? config.split(',') : []) {
    const [email, login, extra] = pair.split('=');
    if (!email || !login || extra !== undefined || (links.has(email) && links.get(email) !== login))
      throw Error('Invalid or conflicting GOOGLE_LINKS.');
    links.set(email, login);
    if (!emails.has(email) || !tailscale.has(login)) members.delete(email);
    else members.set(email, login);
  }
  return members;
}

// Membership from the deploy configuration, kept with runtime members (lib/members.mjs).
export class GoogleAccounts extends Members {
  constructor(db, members, tailscale, owner) {
    if (members instanceof Set) members = googleMembership(members, new Set());
    super(db, {file: members, tailscale, owner});
  }
}
