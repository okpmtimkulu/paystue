/** Boundary to the bank account verification service (AVS). */
export interface AvsRequest { branch: string; account: string; accountType: string; idNumber: string | null; regNo: string | null; holderName: string }
export interface AvsResult {
  available: boolean; ref: string;
  found?: boolean; idMatch?: boolean; nameMatch?: boolean; open?: boolean; acceptsCredits?: boolean;
}
export interface AvsProvider { name: string; verify(r: AvsRequest): Promise<AvsResult> }

/**
 * Test-environment AVS. The account's last four digits choose the answer, so testers can
 * trigger every outcome: 9993 not found, 9994 ID mismatch, 9995 closed, 9996 no credits, 9997 service unavailable.
 */
let n = 0;
export const simulatedAvs: AvsProvider = {
  name: 'simulator',
  async verify({ account }) {
    const t = account.slice(-4), ref = `AVS${Date.now().toString(36).toUpperCase()}${(n++).toString(36).toUpperCase().padStart(4, '0')}`;
    if (t === '9997') return { available: false, ref };
    if (t === '9993') return { available: true, ref, found: false, idMatch: false, nameMatch: false, open: false, acceptsCredits: false };
    return { available: true, ref, found: true, idMatch: t !== '9994', nameMatch: t !== '9994', open: t !== '9995', acceptsCredits: t !== '9995' && t !== '9996' };
  },
};
