import { z } from "zod";

const fraction = z.number().min(0).max(1);
const positiveFraction = z.number().gt(0).max(1);

const imagePoint = z.strictObject({
  kind: z.literal("point"),
  x: fraction,
  y: fraction,
});
const imageRectangle = z
  .strictObject({
    kind: z.literal("rectangle"),
    x: fraction,
    y: fraction,
    width: positiveFraction,
    height: positiveFraction,
  })
  .refine(({ x, y, width, height }) => x + width <= 1 && y + height <= 1);

export const imageRegion = z.discriminatedUnion("kind", [
  imagePoint,
  imageRectangle,
]);
export type ImageRegion = z.infer<typeof imageRegion>;

export const imageRevisionAnchor = z.strictObject({
  kind: z.literal("image"),
  attachmentId: z.uuid(),
  generation: z.int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  renditionSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  region: imageRegion,
});
export type ImageRevisionAnchor = z.infer<typeof imageRevisionAnchor>;

/** Convert a point in the rendered raster's rect into revision-relative coordinates. */
export function normalizedImagePoint(
  rect: Readonly<{ left: number; top: number; width: number; height: number }>,
  clientX: number,
  clientY: number,
): z.infer<typeof imagePoint> | null {
  if (!(rect.width > 0 && rect.height > 0)) return null;
  const x = (clientX - rect.left) / rect.width;
  const y = (clientY - rect.top) / rect.height;
  const parsed = imagePoint.safeParse({ kind: "point", x, y });

  return parsed.success ? parsed.data : null;
}
