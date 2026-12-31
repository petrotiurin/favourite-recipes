// An ingredient's icon (images/ingredients/<catalogue id>.webp) on its soft tile, or its first letter when it has none yet. The name is always beside it.
export default function FoodIcon({ name, src }: { name: string; src?: string }) {
  return (
    <span class="food-icon" aria-hidden="true">
      {src ? <img src={src} alt="" width="42" height="42" loading="lazy" decoding="async" /> : name.charAt(0).toUpperCase()}
    </span>
  );
}
