'use strict';

const methods = {
  trigger: 'getFlowCardTriggers',
  condition: 'getFlowCardConditions',
  action: 'getFlowCardActions',
};

function validId(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

async function readCardIds(flowApi, type) {
  try {
    const inventory = await flowApi[methods[type]]({ $cache: false });
    const prototype = Object.getPrototypeOf(inventory);
    if (!Array.isArray(inventory) && prototype !== Object.prototype && prototype !== null) {
      throw new Error();
    }
    const cards = Array.isArray(inventory) ? inventory : Object.values(inventory);
    const ids = new Set();
    for (const card of cards) {
      if (!validId(card?.id) || (Object.hasOwn(card, 'uri') && !validId(card.uri))
        || (Object.hasOwn(card, 'ownerUri') && !validId(card.ownerUri))) {
        throw new Error();
      }
      ids.add(card.id);
      const uri = card.uri || card.ownerUri;
      if (uri && !card.id.startsWith('homey:')) {
        ids.add(`${uri}:${card.id}`);
      }
    }
    return ids;
  } catch {
    throw new Error(`Could not verify the ${type} card inventory. Check Homey and Flow permissions, then try again.`);
  }
}

module.exports = { readCardIds };
