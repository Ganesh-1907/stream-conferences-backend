// Server-side registration pricing.
//
// The browser used to send the amount to charge and the server believed it, so anyone could pay
// any price. This module recomputes the price from the event's own fee table using exactly the
// same rules as the microsite (pages/microsite/fees.tsx and register.tsx), so a normal checkout
// produces an identical number and a tampered one is rejected.

export const EVENT_CURRENCIES = ['USD', 'GBP', 'EUR'];

// The browser decides "has this deadline passed" using the visitor's local clock, the server uses
// its own. A day of grace stops a visitor in another timezone being rejected on deadline day.
const DEADLINE_GRACE_MS = 24 * 60 * 60 * 1000;

/** Same normalisation the microsite applies to `event.fees` (tier format or legacy flat list). */
export function normalizeFeesToDeadlineTiers(rawFees) {
  if (!rawFees || !Array.isArray(rawFees) || rawFees.length === 0) return [];

  if (rawFees[0] && (rawFees[0].categories || rawFees[0].title)) {
    return rawFees;
  }

  const dateMap = new Map();
  rawFees.forEach((fee, idx) => {
    const label = fee.dateLabel || fee.type || `Deadline ${idx + 1}`;
    if (!dateMap.has(label)) {
      dateMap.set(label, {
        id: `d_${idx}`,
        title: label,
        dateText: fee.dateLabel || '',
        deadlineDate: fee.deadline ? String(fee.deadline).slice(0, 10) : '',
        categories: []
      });
    }
    const tier = dateMap.get(label);
    let cat = tier.categories.find((c) => c.name === (fee.type || 'General'));
    if (!cat) {
      cat = { id: `c_${tier.categories.length}`, name: fee.type || 'General', items: [] };
      tier.categories.push(cat);
    }
    cat.items.push({
      id: `i_${cat.items.length}`,
      name: fee.dateLabel ? `${fee.type || 'Registration'} (${fee.dateLabel})` : fee.type || 'Registration',
      prices: { USD: Number(fee.usd) || 0, GBP: Number(fee.gbp) || 0, EUR: Number(fee.eur) || 0 }
    });
  });
  return Array.from(dateMap.values());
}

/** True when the tier's deadline (plus one day of grace) has passed. */
export function isTierExpired(tier, now = Date.now()) {
  if (!tier) return false;
  const deadline = tier.deadline || tier.deadlineDate;
  if (deadline) {
    const d = new Date(deadline);
    if (!Number.isNaN(d.getTime())) {
      if (typeof deadline === 'string' && !deadline.includes('T') && !deadline.includes(':')) {
        d.setUTCHours(23, 59, 59, 999);
      }
      return d.getTime() + DEADLINE_GRACE_MS < now;
    }
  }
  if (tier.dateText && typeof tier.dateText === 'string') {
    const cleanText = tier.dateText.replace(/^(on\/before|on or before|before)\s+/i, '').trim();
    if (cleanText && cleanText.toLowerCase() !== 'final') {
      const parsed = Date.parse(cleanText);
      if (!Number.isNaN(parsed)) {
        const d = new Date(parsed);
        d.setHours(23, 59, 59, 999);
        return d.getTime() + DEADLINE_GRACE_MS < now;
      }
    }
  }
  return false;
}

/** Every registration option of the event, labelled exactly like the microsite labels them. */
export function listFeeOptions(fees, now = Date.now()) {
  const tiers = normalizeFeesToDeadlineTiers(fees);
  const options = [];
  tiers.forEach((tier, tIdx) => {
    const tierTitle = tier.title || `Deadline Tier #${tIdx + 1}`;
    const expired = isTierExpired(tier, now);
    (Array.isArray(tier.categories) ? tier.categories : []).forEach((cat) => {
      (Array.isArray(cat.items) ? cat.items : []).forEach((item) => {
        options.push({
          // Trimmed because the incoming category is trimmed too (a fee name with a stray leading or
          // trailing space must still match what the visitor selected).
          label: `${cat.name || 'General'} - ${item.name || 'Registration'} (${tierTitle})`.trim(),
          prices: {
            USD: Number(item.prices?.USD) || 0,
            GBP: Number(item.prices?.GBP) || 0,
            EUR: Number(item.prices?.EUR) || 0
          },
          expired
        });
      });
    });
  });
  return options;
}

/** Add-on groups, resolved the same way the microsite does. */
export function listAddonGroups(event) {
  if (Array.isArray(event.globalAddons) && event.globalAddons.length > 0) {
    return event.globalAddons.filter((g) => Array.isArray(g.levels) && g.levels.length > 0);
  }
  if (Array.isArray(event.accommodationFees) && event.accommodationFees.length > 0) {
    return [{
      id: 'addon_legacy_acc',
      title: event.globalAddonTitle || 'Accommodation Package',
      levels: event.accommodationFees
    }];
  }
  return [];
}

const toSubunits = (major) => Math.round(Number(major) * 100);

export class PricingError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * Works out what an order for this event must cost.
 *
 * Returns null when the event has no fee table at all (the caller then uses the legacy flat
 * price list). Otherwise returns:
 *   { currency, addons, addonTotal, candidates: [{ total, registrationFee }] }
 * where every total/fee is in the currency's smallest unit (cents). There can be more than one
 * candidate only if the event lists two identical labels with different prices.
 * Throws PricingError for an unknown category, currency or add-on.
 */
export function priceRegistration({ event, category, currency, addons, now = Date.now() }) {
  const tiers = normalizeFeesToDeadlineTiers(event?.fees);
  if (tiers.length === 0) return null;

  const cur = String(currency || '').toUpperCase();
  if (!EVENT_CURRENCIES.includes(cur)) {
    throw new PricingError('Unsupported currency for this event.');
  }

  const matches = listFeeOptions(event.fees, now).filter((o) => o.label === category && !o.expired);
  if (matches.length === 0) {
    throw new PricingError('The selected registration category is no longer available. Please refresh the page and choose again.');
  }

  const groups = listAddonGroups(event);
  const currKey = cur.toLowerCase();
  const resolved = [];
  const seenGroups = new Set();
  for (const sel of Array.isArray(addons) ? addons : []) {
    const groupKey = String(sel?.addonId ?? '');
    const levelKey = String(sel?.levelId ?? '');
    if (!groupKey || levelKey === '' || levelKey === 'none') continue;
    const group = groups.find((g) => String(g.id || g.title) === groupKey);
    const level = group?.levels.find((lvl, idx) => String(lvl.id || String(idx)) === levelKey);
    if (!group || !level || seenGroups.has(groupKey)) {
      throw new PricingError('Invalid add-on selection. Please refresh the page and try again.');
    }
    seenGroups.add(groupKey);
    const fee = Number(level[currKey] ?? level[cur] ?? 0) || 0;
    resolved.push({
      addonId: groupKey,
      title: group.title || 'Add-On',
      levelId: String(level.id || levelKey),
      levelTitle: level.title,
      fee
    });
  }

  const addonSubunits = resolved.reduce((sum, a) => sum + toSubunits(a.fee), 0);
  const seen = new Set();
  const candidates = [];
  for (const match of matches) {
    const registrationFee = toSubunits(match.prices[cur]);
    const total = registrationFee + addonSubunits;
    if (!seen.has(total)) {
      seen.add(total);
      candidates.push({ total, registrationFee });
    }
  }

  return { currency: cur, addons: resolved, addonTotal: addonSubunits, candidates };
}
