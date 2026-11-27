'use client';

import JsBarcode from 'jsbarcode';
import { useEffect, useRef } from 'react';

/** Code 128 barcode for an accession number (SPC-001). */
export function Barcode({ value, height = 40, showText = true }: { value: string; height?: number; showText?: boolean }) {
  const ref = useRef<SVGSVGElement>(null);
  useEffect(() => {
    if (ref.current) {
      JsBarcode(ref.current, value, { format: 'CODE128', height, width: 1.6, margin: 0, displayValue: showText, fontSize: 12, font: 'monospace' });
    }
  }, [value, height, showText]);
  return <svg ref={ref} role="img" aria-label={`Barcode ${value}`} />;
}
