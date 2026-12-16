// SPDX-License-Identifier: MPL-2.0
import type { ProductMode } from "./transition";

export function Headline({ product }: { product: ProductMode }) {
  return (
    <h1 className="kz-headline">
      {product === "box" ? (
        <>Files that travel <span>straight.</span></>
      ) : (
        <>Short links, <span>zero strings.</span></>
      )}
    </h1>
  );
}
