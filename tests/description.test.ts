import { assertTetherDescription } from "pi-tether-core/description";
import { it } from "vitest";

it("keeps the adapter description and release card consistent with its declared facts", () => {
  const root = new URL("../", import.meta.url);
  assertTetherDescription(root, new URL("META.json", root));
});
