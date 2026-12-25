// /shop list in pages: 25 items with 100-character descriptions can pass the 4,096 characters an embed holds.

export const SHOP_PAGE_SIZE = 10;
/** Discord's limit for an embed description */
const EMBED_TEXT_MAX = 4096;

export type ShopListItem = { name: string; price: number; roleId: string | null; stock: number | null; description: string | null };

/** the lines of one page (1-based; out-of-range pages land on the nearest real one) and how many pages there are */
export function shopListPage(items: ShopListItem[], page: number, perPage = SHOP_PAGE_SIZE) {
  const pages = Math.max(1, Math.ceil(items.length / perPage));
  const current = Math.min(pages, Math.max(1, Math.trunc(page) || 1));
  const lines = items
    .slice((current - 1) * perPage, current * perPage)
    .map(
      (i) =>
        `**${i.name}** · ${i.price} coins${i.roleId ? ` · <@&${i.roleId}>` : " · badge"}${i.stock !== null ? ` · ${i.stock} left` : ""}${i.description ? `\n> ${i.description.slice(0, 100)}` : ""}`,
    );
  let text = lines.join("\n");
  // a safety net: ten items fit easily, but never send more than an embed can hold
  if (text.length > EMBED_TEXT_MAX) text = `${text.slice(0, EMBED_TEXT_MAX - 1)}…`;
  return { text, page: current, pages };
}
