/**
 * Snapshot once, before the first preview. CSS applies translate, rotate, scale, then transform.
 * Leave translate in place and put the pointer delta ahead of rotation and scaling so it stays
 * in the parent's axes. The computed transform also includes SVG presentation attributes.
 */
export function dragTransform(style: CSSStyleDeclaration) {
  const { rotate, scale, transform } = style;
  const overrides: Record<string, string> = {};
  let suffix = "";
  if (rotate && rotate !== "none") {
    const parts = rotate.split(" ");
    if (parts.length === 4) suffix += ` rotate3d(${parts.join(", ")})`;
    else if (parts.length === 2) suffix += ` rotate${parts[0]}(${parts[1]})`;
    else suffix += ` rotate(${rotate})`;
    overrides.rotate = "none";
  }
  if (scale && scale !== "none") {
    const parts = scale.split(" ");
    suffix += ` ${parts.length === 3 ? "scale3d" : "scale"}(${parts.join(", ")})`;
    overrides.scale = "none";
  }
  if (transform && transform !== "none") suffix += ` ${transform}`;
  return { suffix, overrides };
}
