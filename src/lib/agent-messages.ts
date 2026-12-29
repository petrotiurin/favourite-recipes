// The words the site copies for an agent (docs/guided-week.md): Muse does the shopping; Claude is the backup. Both read the list from the recipes MCP
// server, so the message only says that it's time and which guide to follow.
export const museMessage = (buy: number): string =>
  `The kitchen check is done. Please order the shopping list from our recipes site: ${buy} item${buy === 1 ? "" : "s"} to buy. ` +
  'Follow the recipes server\'s guide: get_workflow_guide({ name: "order" }). Stop before the checkout: I\'ll check the basket and pay.';

export const SHOPS = [
  { name: "Ocado", guide: "ocado-shop" },
  { name: "Sainsbury's", guide: "sainsburys-shop" },
] as const;
export const claudeMessage = (shop: (typeof SHOPS)[number]): string =>
  `Shop at ${shop.name}: fill the basket from our shopping list. Follow the Favourite recipes server's guide: get_workflow_guide({ name: "${shop.guide}" }).`;
