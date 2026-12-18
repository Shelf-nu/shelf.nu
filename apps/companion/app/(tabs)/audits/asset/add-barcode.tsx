import AddBarcodeScreen from "@/app/(tabs)/assets/add-barcode";
import { AssetHostStackProvider } from "@/lib/asset-host-stack";

/**
 * The add-code screen, mounted in the Audits stack. Opened from the code
 * section of an asset or kit detail that was itself opened from an audit.
 *
 * The same screen as the Assets tab's. Adding a code or cancelling calls
 * `router.back()`, which pops to the detail below it in this stack, and back
 * from there returns to the audit. The Assets tab's stack is never touched.
 *
 * @see {@link file://../../../../lib/asset-routes.ts} why the screen is mounted twice
 * @returns The add-code screen for the `assetId` or `kitId` search param
 */
export default function AuditAddBarcodeScreen() {
  return (
    <AssetHostStackProvider stack="audits">
      <AddBarcodeScreen />
    </AssetHostStackProvider>
  );
}
