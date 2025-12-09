import { useState, useRef, useEffect, useCallback } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import { QrCode, Package, CheckCircle2, XCircle, AlertTriangle } from "lucide-react";
import BarcodeScanner from "@/components/BarcodeScanner";
import { publishTableRefresh } from "@/lib/eventBus";

interface Product {
  id: string;
  name: string;
  brand: string;
  master_sku: string;
  barcode: string;
  available_units: number;
  vendor_name: string;
  color?: string;
  standard_size?: string;
}

interface PurchaseOrder {
  id: string;
  product_id: string;
  quantity_ordered: number;
  quantity_received: number;
  status: string;
  products: Product;
}

interface ReceiveScanModalProps {
  order: PurchaseOrder;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onComplete: () => void;
}

export function ReceiveScanModal({
  order,
  open,
  onOpenChange,
  onComplete,
}: ReceiveScanModalProps) {
  const [scannedCount, setScannedCount] = useState(0);
  const [lastScanResult, setLastScanResult] = useState<"success" | "error" | null>(null);
  const [lastScanMessage, setLastScanMessage] = useState("");
  const [manualBarcode, setManualBarcode] = useState("");
  const [processing, setProcessing] = useState(false);
  const lastScanTimeRef = useRef<number>(0);
  const lastScannedBarcodeRef = useRef<string>("");
  const scanProcessedRef = useRef<Set<string>>(new Set());

  const remaining = order.quantity_ordered - order.quantity_received - scannedCount;
  const expectedBarcode = order.products.barcode?.trim();
  const expectedMasterSku = order.products.master_sku?.trim();

  // Reset state when modal opens
  useEffect(() => {
    if (open) {
      setScannedCount(0);
      setLastScanResult(null);
      setLastScanMessage("");
      setManualBarcode("");
      lastScannedBarcodeRef.current = "";
      scanProcessedRef.current = new Set();
    }
  }, [open]);

  // Resolve barcode to product(s) - similar to ScanLog logic
  const resolveBarcodeToProductId = async (barcode: string): Promise<string | null> => {
    const trimmedBarcode = barcode.trim();

    // Check sku_aliases
    const { data: aliases } = await supabase
      .from("sku_aliases")
      .select("product_id")
      .eq("alias_type", "barcode")
      .eq("alias_value", trimmedBarcode);

    // Check products table by barcode
    const { data: productsByBarcode } = await supabase
      .from("products")
      .select("id")
      .eq("barcode", trimmedBarcode);

    // Check products table by master_sku
    const { data: productsBySku } = await supabase
      .from("products")
      .select("id")
      .eq("master_sku", trimmedBarcode);

    // Collect all matching product IDs
    const productIds = new Set<string>();
    aliases?.forEach((a) => productIds.add(a.product_id));
    productsByBarcode?.forEach((p) => productIds.add(p.id));
    productsBySku?.forEach((p) => productIds.add(p.id));

    // Return the product ID if it matches the expected product
    if (productIds.has(order.product_id)) {
      return order.product_id;
    }

    return null;
  };

  // Use a ref to store the handler to prevent re-creation issues
  const handleBarcodeScanRef = useRef<((barcode: string) => Promise<void>) | null>(null);
  
  // Track if we're currently processing to prevent any double-processing
  const isProcessingRef = useRef(false);
  
  handleBarcodeScanRef.current = async (barcode: string) => {
    const trimmedBarcode = barcode.trim();
    const now = Date.now();
    
    // CRITICAL: Prevent any concurrent processing
    if (isProcessingRef.current) {
      console.log("[ReceiveScanModal] Already processing, ignoring:", trimmedBarcode);
      return;
    }
    
    // Create unique scan key with timestamp bucket (2 second window)
    const scanKey = `${trimmedBarcode}-${Math.floor(now / 2000)}`;
    
    // If we already processed this exact scan in this time window, ignore
    if (scanProcessedRef.current.has(scanKey)) {
      console.log("[ReceiveScanModal] Duplicate scan ignored:", scanKey);
      return;
    }
    
    // Prevent rapid scans within 1 second
    if (now - lastScanTimeRef.current < 1000) {
      console.log("[ReceiveScanModal] Scan too fast, ignoring. Delta:", now - lastScanTimeRef.current);
      return;
    }
    
    // Mark as processing IMMEDIATELY before any async work
    isProcessingRef.current = true;
    scanProcessedRef.current.add(scanKey);
    lastScanTimeRef.current = now;
    lastScannedBarcodeRef.current = trimmedBarcode;

    console.log("[ReceiveScanModal] Processing scan:", trimmedBarcode, "at", now);

    setProcessing(true);

    try {
      // Resolve barcode to product
      const matchedProductId = await resolveBarcodeToProductId(trimmedBarcode);

      if (matchedProductId === order.product_id) {
        // Barcode matches expected product - increment count
        setScannedCount((prev) => {
          console.log("[ReceiveScanModal] Incrementing count from", prev, "to", prev + 1);
          return prev + 1;
        });
        setLastScanResult("success");
        setLastScanMessage(`Scanned: ${trimmedBarcode}`);
        toast.success(`+1 ${order.products.name}`);
      } else {
        // Barcode doesn't match
        setLastScanResult("error");
        setLastScanMessage(`Wrong product! Expected: ${expectedMasterSku}`);
        toast.error(`Wrong product scanned. Expected: ${order.products.name}`);
      }
    } catch (error) {
      console.error("[ReceiveScanModal] Error processing scan:", error);
      setLastScanResult("error");
      setLastScanMessage("Error processing scan");
      toast.error("Error processing scan");
    } finally {
      setProcessing(false);
      // Release the processing lock after a delay to prevent rapid re-processing
      setTimeout(() => {
        isProcessingRef.current = false;
      }, 500);
    }
  };

  // Stable callback that uses the ref - this NEVER changes identity
  const handleBarcodeScan = useCallback((barcode: string) => {
    if (handleBarcodeScanRef.current) {
      handleBarcodeScanRef.current(barcode);
    }
  }, []);

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (manualBarcode.trim()) {
      handleBarcodeScan(manualBarcode.trim());
      setManualBarcode("");
    }
  };

  const handleConfirmReceive = async () => {
    if (scannedCount === 0) {
      toast.error("No items scanned");
      return;
    }

    setProcessing(true);

    try {
      const newReceived = order.quantity_received + scannedCount;
      const isFullyReceived = newReceived >= order.quantity_ordered;

      // Update purchase order
      const { error: orderError } = await supabase
        .from("purchase_orders")
        .update({
          quantity_received: newReceived,
          status: isFullyReceived ? "received" : "partially_received",
          received_at: isFullyReceived ? new Date().toISOString() : null,
        })
        .eq("id", order.id);

      if (orderError) throw orderError;

      // Update product inventory
      const { error: productError } = await supabase
        .from("products")
        .update({
          available_units: order.products.available_units + scannedCount,
        })
        .eq("id", order.product_id);

      if (productError) throw productError;

      // Create scan log entries
      const { error: logError } = await supabase.from("scan_logs").insert({
        product_id: order.product_id,
        scan_mode: "receive",
        quantity: scannedCount,
      });

      if (logError) {
        console.error("Error creating scan log:", logError);
        // Don't fail the receive, just log the error
      }

      publishTableRefresh("products");
      publishTableRefresh("purchase_orders");
      publishTableRefresh("scan_logs");

      toast.success(
        isFullyReceived
          ? `Received all ${scannedCount} units of ${order.products.name}`
          : `Received ${scannedCount} units of ${order.products.name}`
      );

      onOpenChange(false);
      onComplete();
    } catch (error) {
      console.error("Error confirming receive:", error);
      toast.error("Failed to update inventory");
    } finally {
      setProcessing(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <QrCode className="h-5 w-5" />
            Scan to Receive
          </DialogTitle>
          <DialogDescription>
            Scan product barcodes to add to inventory
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {/* Product Info */}
          <div className="p-3 rounded-lg border bg-muted/50">
            <div className="flex items-center gap-2 mb-2">
              <Package className="h-4 w-4 text-muted-foreground" />
              <span className="font-medium">{order.products.name}</span>
            </div>
            <div className="grid grid-cols-2 gap-2 text-sm">
              <div>
                <span className="text-muted-foreground">SKU:</span>{" "}
                <span className="font-mono">{order.products.master_sku}</span>
              </div>
              {order.products.barcode && (
                <div>
                  <span className="text-muted-foreground">Barcode:</span>{" "}
                  <span className="font-mono">{order.products.barcode}</span>
                </div>
              )}
              {order.products.color && (
                <div>
                  <span className="text-muted-foreground">Color:</span>{" "}
                  <span>{order.products.color}</span>
                </div>
              )}
              {order.products.standard_size && (
                <div>
                  <span className="text-muted-foreground">Size:</span>{" "}
                  <span>{order.products.standard_size}</span>
                </div>
              )}
            </div>
          </div>

          {/* Progress */}
          <div className="flex items-center justify-between p-3 rounded-lg border bg-primary/5">
            <div className="flex gap-3">
              <Badge variant="outline" className="bg-primary/20 text-primary border-primary/30">
                Ordered: {order.quantity_ordered}
              </Badge>
              {order.quantity_received > 0 && (
                <Badge variant="outline" className="bg-green-500/20 text-green-600 border-green-500/30">
                  Already Received: {order.quantity_received}
                </Badge>
              )}
            </div>
            <Badge
              variant="outline"
              className={
                scannedCount > 0
                  ? "bg-green-500/20 text-green-600 border-green-500/30"
                  : "bg-muted text-muted-foreground"
              }
            >
              Scanned: {scannedCount}
            </Badge>
          </div>

          {/* Remaining Counter */}
          <div className="text-center py-4">
            <div className="text-4xl font-bold text-primary">{remaining}</div>
            <div className="text-sm text-muted-foreground">units remaining</div>
          </div>

          {/* Last Scan Result */}
          {lastScanResult && (
            <div
              className={`p-3 rounded-lg flex items-center gap-2 ${
                lastScanResult === "success"
                  ? "bg-green-500/10 text-green-600 border border-green-500/30"
                  : "bg-destructive/10 text-destructive border border-destructive/30"
              }`}
            >
              {lastScanResult === "success" ? (
                <CheckCircle2 className="h-5 w-5" />
              ) : (
                <XCircle className="h-5 w-5" />
              )}
              <span className="text-sm">{lastScanMessage}</span>
            </div>
          )}

          {/* Scanner */}
          <div className="flex justify-center">
            <BarcodeScanner onScan={handleBarcodeScan} />
          </div>

          {/* Manual Input */}
          <form onSubmit={handleManualSubmit} className="flex gap-2">
            <Input
              placeholder="Enter barcode manually..."
              value={manualBarcode}
              onChange={(e) => setManualBarcode(e.target.value)}
              className="flex-1"
            />
            <Button type="submit" variant="outline" disabled={!manualBarcode.trim() || processing}>
              Add
            </Button>
          </form>

          {/* Actions */}
          <div className="flex gap-2 pt-2">
            <Button
              variant="outline"
              className="flex-1"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              className="flex-1"
              onClick={handleConfirmReceive}
              disabled={scannedCount === 0 || processing}
            >
              <CheckCircle2 className="h-4 w-4 mr-2" />
              Confirm Receive ({scannedCount})
            </Button>
          </div>

          {/* Warning if remaining is 0 */}
          {remaining <= 0 && scannedCount > 0 && (
            <div className="p-3 rounded-lg bg-warning/10 border border-warning/30 flex items-center gap-2 text-warning">
              <AlertTriangle className="h-4 w-4" />
              <span className="text-sm">All ordered units have been scanned</span>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
