type PromotionBadgeTone = "timed" | "curated" | "limited" | "campaign" | "discount" | "neutral";

type PromotionBadgeProps = {
  label: string;
  tone?: PromotionBadgeTone;
};

const toneClassNames: Record<PromotionBadgeTone, string> = {
  // «پیشنهاد لحظه‌ای»: the same amber→orange→red gradient the card
  // stripe, the discount pill and the product-detail banner paint.
  // No border on gradient pills so background-origin/clip never wraps 1px at rounded corners.
  timed: "border-0 bg-kala-timed-gradient kala-timed-badge-text px-2.5 py-[5px] text-white shadow-sm",
  curated: "border border-ekg-200 bg-ekg-50 px-2 py-1 text-ekg-700",
  limited: "border border-red-200 bg-red-50 px-2 py-1 text-red-600",
  campaign: "border border-blue-100 bg-blue-50 px-2 py-1 text-blue-700",
  discount: "border border-kala-200 bg-white px-2 py-1 text-kala-700",
  neutral: "border border-gray-200 bg-white px-2 py-1 text-gray-600",
};

export default function PromotionBadge({ label, tone = "neutral" }: PromotionBadgeProps) {
  return (
    <span className={`inline-flex items-center rounded-full text-[10px] font-bold leading-none whitespace-nowrap ${toneClassNames[tone]}`}>
      {label}
    </span>
  );
}
