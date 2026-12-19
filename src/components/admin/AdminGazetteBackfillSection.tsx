/**
 * Admin gazette backfill (Operations > Gazette Backfill).
 *
 * POST /api/admin/gazette/backfill — chunked BTEB gazette loading.
 * The endpoint returns immediately; the build runs in the background
 * (watch the server [Gazette Index] log lines, or check a known roll
 * via GET /api/results/gazette). One chunk at a time, chunk 0 first,
 * then chunks 1-12 newest exam first, rescrutiny files after their
 * main exam files.
 *
 * Chunks and verdicts come from the v2 verifier run
 * (scripts/gazette-backfill-verify.mts): 71 SAFE / 29 deferred /
 * 2 failed-to-verify of 102 manifest files. Files the verifier
 * flagged (requiresLayoutText) are SKIPPED by the server — they are
 * never indexed wrong. The file IDs below are the public Google
 * Drive IDs already listed in the repo manifest.
 *
 * Auth: all calls go through `useAdminRequest().request`, which sends
 * the in-memory admin session token as a Bearer header — the same
 * pattern every other admin section uses. No token is read from
 * storage here, and no console snippet is involved: this control is
 * the proper way to trigger a backfill.
 */
import React, { useState } from 'react';
import { useApp } from '../../context/AppContext';
import {
  AdminCard,
  AdminEmpty,
  AdminError,
  AdminSectionTitle,
  AdminSuccess,
  primaryBtnCls,
  useAdminRequest,
} from './shared';
import { Database, Play } from 'lucide-react';

type GazetteChunk = {
  id: number;
  title: string;
  exam: string;
  fileIds: string[];
  safeFiles: number;
  safeEntries: number;
  deferredFiles: number;
  failedFiles: number;
  note?: string;
};

/**
 * Chunk contents from the v2 chunk plan
 * (goals/diplomamate-cross-platform-app/hidden_files/gazette-backfill-chunks.md).
 * Keep in sync with that file — it is the source of truth.
 */
const GAZETTE_CHUNKS: GazetteChunk[] = [
  {
    id: 0,
    title: 'Chunk 0 — Nov 2026 correction',
    exam: 'Diploma in Engineering, Examination 2025 (Held Nov 2026) — run FIRST',
    fileIds: [
      '1XqSFilA9sqHI9eU3CHETIuXUdHVCOEN1',
      '1qV4X7lCoJ3u3sCuysnB8OAugC8VOW8Um',
      '1uY2UK2Xpy3qL5__u2-m7dYB9Pxp4CQ93',
      '1j5gZL_28zkJGyl9A6T2e37KfC_1yUh4V',
      '1BAuAYpineW_aeksgTV707fsDLPCcCUx5',
      '16sZxzsuBL6SSSDMZRcF7JIXFGNG4JCkj',
      '1pajfH9S--ry59E-KQ9zlUPyZm6p3VnmS',
      '1D9agfvW3Q0iB2LjajWWMsObSwnT415EQ',
      '15lfE-gCcP3IxXWFSacKR_g0ktuHWRpm9',
      '1CjJKR-8Rhw5lR0FGpxpIoRfc7hpce-up',
      '1TSU6kfPJy-CKEarQNDWbuKtrgZqHsAAT',
    ],
    safeFiles: 9,
    safeEntries: 124809,
    deferredFiles: 2,
    failedFiles: 0,
    note: 'Fixes rolls 200017 and 734642 (referred). Rolls 721898 and 313834 stay droppedOut — correct, disciplinary expulsion — do not “fix” them.',
  },
  {
    id: 1,
    title: 'Chunk 1 — Examination 2025',
    exam: 'Diploma in Engineering, Examination 2025 (Held Jan–Mar 2026)',
    fileIds: [
      '1svyosJxLr1WmJfdeFqiv6FpxLDWPtI7l',
      '1t48JMSGDeuunY5OpSQU8JVZi7x_-QLtN',
      '1USQsHUvPTk226cwEOAK7G6jUsgfT9A33',
      '1Mf6qwCDmri_wWqgUqviqDHY94sYNrgrP',
      '18EnUNYazenbO8Gl21LlvhMAKfpBLfbLH',
      '1uq5Mz9H-t2dCmFJVZoxKzZQigG6bM8TR',
      '1pJ7Y0myJ8CYRh1ZkpGdrYmtx9NUryFft',
      '1TzUtPAo5Qtz-a80Lads4CaGdeiKoRzPr',
      '1MjwdAdGdUlNBsm1g1YU6Kj6Rarf3ATtX',
      '1TUDdBLrMOaPic4nAX3w-gBU23v1hIQWO',
      '12-zd8aKhZ4REm7ivgtxTR-q2144LDsCS',
      '1Yxrw1mCAfYbE3u35GyViDU4zaFtL0dtt',
    ],
    safeFiles: 7,
    safeEntries: 9992,
    deferredFiles: 3,
    failedFiles: 2,
  },
  {
    id: 2,
    title: 'Chunk 2 — Examination 2024',
    exam: 'Diploma in Engineering, Examination 2024 (Held Jul–Aug 2025)',
    fileIds: [
      '1mglCwfDobQ4rYYy-hoC6ycI4eM7jzInI',
      '13Qc6nIZ5scy03GPTGfjNm-QbZjvua5Am',
      '1e_1O269_ZQs-zPdNSsr3JqBRrv7yCJqI',
      '1oBk9-9Ea6xEb1BmbUKAsobxaB4GlzC12',
      '1j88Ya-Nz0-sTVcvQx--JUj3rN5po5ePP',
      '1lCG4KZAopV3lW8Sg6cVegOwDM8MIlCqr',
      '1KPQ3S22JADUs_5flIMz4pTb07l8OKMex',
      '1aAGul_tSv-YbofwtFuc_7y3TLIdx9HD9',
      '1rhz3-BLkrNaKCp_YgnfEW0Yfx6XPKYl9',
      '1T2eSZ69QVVog4d0AoTlSb3Gwm3te44FE',
    ],
    safeFiles: 8,
    safeEntries: 41906,
    deferredFiles: 2,
    failedFiles: 0,
  },
  {
    id: 3,
    title: 'Chunk 3 — Examination 2024',
    exam: 'Diploma in Engineering, Examination 2024 (Held Dec 2024–Jan 2025)',
    fileIds: [
      '1TX1EtL7CNCHZZNKBIevvZvM9mmu4OP83',
      '1JFyQC_lkZ9w6CU6DkbRCWnepyHFkQ59Z',
      '1BXe0v-OLvD7fUtDcihl-vpq_L5dF1chw',
      '16Iz57sO756cEwfwL-fZVO-QwAb1COs1K',
      '1848wiVkGmVMjz6hraIyakLtaD89ubxzX',
      '1B82JPRZHuTX1_2OAFVfV0GXtEop4foFz',
      '1DjEJJtC-SiiG4vpPYHeGoKJuzOukk02l',
      '1rNAE4AH3UyoGHy4Kh8khhNYTVas9QVtJ',
      '1zevj-RYpcnyHgNfgPRAvPv7ipwqVrSx2',
      '1g3LGlgbb6HOGKpQ5_wf2NAqjqvJcfq36',
    ],
    safeFiles: 9,
    safeEntries: 59683,
    deferredFiles: 1,
    failedFiles: 0,
  },
  {
    id: 4,
    title: 'Chunk 4 — Examination 2023',
    exam: 'Diploma in Engineering, Examination 2023 (Held May–Jun 2024)',
    fileIds: [
      '1aYeZ_7VGyzZ2IUGr4DG_6ko-FUwDDLCx',
      '1kb-85AitAuKtED2oqql5acm8VkLf9K7C',
      '1I-s9afxmQMeP8taIu7fEBE-0kQ97tt5E',
      '11AmpU968NVf5v84oiiuFL4b3iTbzbK1C',
      '1Rs_EltyqJITViDPQV1DUX-0G5mvUQzAD',
      '12ulTMfKX_QehEqCH4i7awVDX6t5CA0Kb',
      '1K_6whNZJhsLai9tMxK8fbF0wVGrxDwz4',
      '1X6zDDyElCEaUlCYaR2zhciH1pKBA9U_O',
      '1l3roNa3U7uZpc1uATDaAz_54qpABn4i-',
    ],
    safeFiles: 5,
    safeEntries: 1399,
    deferredFiles: 4,
    failedFiles: 0,
  },
  {
    id: 5,
    title: 'Chunk 5 — Examination 2023',
    exam: 'Diploma in Engineering, Examination 2023 (Held Dec 2023)',
    fileIds: [
      '17SfAJtizevqr9qWOjxgLt1i10TdV63IY',
      '1DfdDrnK5-LeGvvCR2t22X7Spw6hQqGDV',
      '1UvRaQ7TQnXnReRud9sgxlzsZ9K__ELgl',
      '1v-3PvodmFps3mujkH9HDjy-8MjO8ZNwb',
      '1daWYlfB098PtLaF-mfk_JpMC2UaQrjk0',
      '1jYSBShfnhQsbGyImq37Uq4E_DMWmoxWg',
      '1Mnd3BbLCF0sbo2huwORZ_I5G1Y7JQJ67',
      '1TwiiqKkMGAYBzB0YuZj6m3_KcWsLsWoI',
      '10MWoj0mQRSd7hUrq8w4fBTKOIW35c_mG',
      '1Z3ZZJz_A5nbJEJZclHGcUSjvdCx8_Wzp',
    ],
    safeFiles: 7,
    safeEntries: 8016,
    deferredFiles: 3,
    failedFiles: 0,
  },
  {
    id: 6,
    title: 'Chunk 6 — Examination 2022',
    exam: 'Diploma in Engineering, Examination 2022 (Held Jul–Aug 2023)',
    fileIds: [
      '1okK-Np1xV9l8FhEZyW8H8pBDHlmwFMJN',
      '1T-wF2ky1P9jGj-UNJZf4UNgHXud8xzaT',
      '1t2kXl7TiTXhA-mvcPbx3sqCqoA8OiaPW',
      '1nHB9lKpAEFw3_JtI5z-KNv3PPqIg-1Tn',
      '1x7g6m6_AievCQb9DaWqUcjJuEKb_ZZH-',
      '1xW0Bd8EdM9vS0feWJ7Hy5SkyFrurYL3t',
      '1fnnpGarj4S05hY2GmGy_JRG3cXv2oU7n',
    ],
    safeFiles: 3,
    safeEntries: 103,
    deferredFiles: 4,
    failedFiles: 0,
  },
  {
    id: 7,
    title: 'Chunk 7 — Examination 2022',
    exam: 'Diploma in Engineering, Examination 2022 (Held Jan–Mar 2023)',
    fileIds: [
      '1vEpBItq5K1iMYDlPl9UnISziAx26OCIr',
      '1F3OKoFuTWWUTmV5cQXYZomAFaeMDBMpG',
      '18IYJXAoyNs6SRurcCq43-IH9rmT61t4E',
      '1_mBg772nfZ4im9WboVSneiG2w_1T-mdZ',
    ],
    safeFiles: 2,
    safeEntries: 56,
    deferredFiles: 2,
    failedFiles: 0,
  },
  {
    id: 8,
    title: 'Chunk 8 — Examination 2021',
    exam: 'Diploma in Engineering, Examination 2021 (Held Aug–Sep 2022)',
    fileIds: [
      '1mUVyMQ8wGBcK1CpP0jvRNYVNhXTr_sR6',
      '1Aw9jC9-yMXFW-ECAJ5KCBc1499x4mgq8',
      '1JVdVulvyt4CGr2DwqIG_o6NKL-njNCP3',
      '1ecTaqnatTHa-W1WhsXfhTT5JkoswGR0P',
      '1p4wsOhcItidxJmK7hIbNuevVKXe12A_N',
      '1OvNT-Yjcv_ihzO9WuJ1SCBESZS-3w-1A',
      '1C8z7Qyn6uKwKG5NuLNt5FxBMgevyeeVD',
    ],
    safeFiles: 4,
    safeEntries: 456,
    deferredFiles: 3,
    failedFiles: 0,
  },
  {
    id: 9,
    title: 'Chunk 9 — Examination 2021',
    exam: 'Diploma in Engineering, Examination 2021 (Held Mar–Apr 2022)',
    fileIds: [
      '1L2jDB24_HxOB3Wg37kNEtrWa9HF8CkoT',
      '1Oq-Mdesd3EHdnMrnJF9ggXwPU6Wz0mJ7',
      '1HaJKFnc4naaKvd6e2CxkhP_MkqbmVBM6',
      '1dYYJtSHr2IIgovS9stLUkVcUJQkabTlQ',
      '1P4d6ZFNp1IfkClYJ9wSqdie-zqJiRow6',
    ],
    safeFiles: 3,
    safeEntries: 1130,
    deferredFiles: 2,
    failedFiles: 0,
  },
  {
    id: 10,
    title: 'Chunk 10 — Examination 2020',
    exam: 'Diploma in Engineering, Examination 2020 (Held Nov–Dec 2021)',
    fileIds: [
      '1xplkv6WkfOiv07-Fx1fIzULBZM1YOKF6',
      '1MuX6fE_wuiobIkLbTDQTORMiRzMK3kMf',
      '1o9zEroCGOT04KWwS-G2t_5yHC36-_NAF',
      '1dkf6t7jgTkypIIbQF_joCsG6ygLjE1KA',
      '12YzQcqK1aMVBMg3E2GEKDM44PsUG9cWR',
      '1_t5t8rY6LolEhJ2iY57I3DVDioA6_Bmu',
      '1A6Pnae_QXvFBRAmREDNXbvGkonWSTzDH',
    ],
    safeFiles: 6,
    safeEntries: 5446,
    deferredFiles: 1,
    failedFiles: 0,
  },
  {
    id: 11,
    title: 'Chunk 11 — Examination 2020',
    exam: 'Diploma in Engineering, Examination 2020 (Held Feb, Mar, Jul 2021)',
    fileIds: [
      '1IA3BT5JV2NjrGL9Z5qGFApMX_A2u_r0S',
      '1xTes3NiSISyji9N7pVRtM4JteJVgSfaW',
      '1v5MMW2AFbzH4ekc1Hh3IRsqNsspMrXab',
      '1CLK7hQyU5E9Y-9SMlO-hlEhnfQuDvClB',
      '1A75fV0vIIfh5WCjH45BeKXhwMV28VCfn',
      '1ksF7SSiJMP8vw3Iouz7FJT42evYRKALf',
      '15xx6Jg6ywv-X1MPNufiooGcPdL1WQ1Ql',
      '1yIhhuIMZS0kBmxZZjpcLpiejdJsO5RRo',
      '16Db9QQAJTtXJGDynxXhJT6V-0rM7imp7',
    ],
    safeFiles: 7,
    safeEntries: 6605,
    deferredFiles: 2,
    failedFiles: 0,
  },
  {
    id: 12,
    title: 'Chunk 12 — Examination 2020',
    exam: 'Diploma in Engineering, Examination 2020 (Held Feb 2021, 8th semester)',
    fileIds: ['1K6YGSyghy9IrJHWOMnhIsmsXymrgLbpx'],
    safeFiles: 1,
    safeEntries: 1130,
    deferredFiles: 0,
    failedFiles: 0,
  },
  {
    id: 13,
    title: 'Chunk 13 — Dec 2026 publications',
    exam: 'BTEB notices dated 15 Dec 2026: Allied 2nd-semester rescrutiny revised result + manual CGPA notice',
    fileIds: [
      're_RESULT_2nd_2016_Allied_Rescrutiny_2026-12-15.pdf',
      'manual-cgpa-2026-12-15',
    ],
    safeFiles: 2,
    safeEntries: 9,
    deferredFiles: 0,
    failedFiles: 0,
    note: 'Adds rolls 190507, 191706, 192262, 192631, 192873, 192951 (Allied 2nd sem) and CGPA for 187869, 186432, 403996. Verify roll 190507 (passed, GPA 3.36) after it finishes.',
  },
];

type ChunkResult = {
  started: boolean;
  mode?: string;
  status?: string;
  filesAccepted: number;
  at: string;
};

export const AdminGazetteBackfillSection: React.FC = () => {
  const { isServerVerifiedAdmin } = useApp();
  const { request } = useAdminRequest();
  const [startingId, setStartingId] = useState<number | null>(null);
  const [results, setResults] = useState<Record<number, ChunkResult>>({});
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  if (!isServerVerifiedAdmin) {
    return <AdminEmpty>A server-verified administrator session is required.</AdminEmpty>;
  }

  const startChunk = async (chunk: GazetteChunk) => {
    setError('');
    setSuccess('');
    setStartingId(chunk.id);
    try {
      const data = await request('/api/admin/gazette/backfill', {
        method: 'POST',
        body: JSON.stringify({ files: chunk.fileIds }),
      });
      const filesAccepted = Array.isArray(data.files) ? data.files.length : chunk.fileIds.length;
      setResults(prev => ({
        ...prev,
        [chunk.id]: {
          started: data.started === true,
          mode: typeof data.mode === 'string' ? data.mode : undefined,
          status: typeof data.status === 'string' ? data.status : undefined,
          filesAccepted,
          at: new Date().toLocaleTimeString(),
        },
      }));
      setSuccess(
        `Chunk ${chunk.id} started — ${filesAccepted} file(s) queued, building in the background. ` +
          `Verify a known roll before starting the next chunk.`
      );
    } catch (startError) {
      setError(startError instanceof Error ? startError.message : 'Could not start this chunk.');
    } finally {
      setStartingId(null);
    }
  };

  return (
    <div className="space-y-3">
      {error && <AdminError message={error} onDismiss={() => setError('')} />}
      {success && <AdminSuccess message={success} />}
      <AdminSectionTitle
        title="Gazette Backfill"
        subtitle="Load BTEB gazette result files into the server index, one exam chunk at a time."
      />

      <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
        <p className="font-bold">How this works</p>
        <p className="mt-1">
          Run chunk 0 first (Nov 2026 correction), then chunks 1–12 newest exam first.
          Each chunk returns immediately and builds in the background — check a known
          roll (for example 200017 or 734642 after chunk 0) before starting the next chunk.
        </p>
        <p className="mt-1">
          Files the verifier flagged are skipped by the server — they are never indexed wrong.
          102 files total: 71 safe (260,731 entries) · 29 deferred + 2 failed-to-verify skipped.
        </p>
      </div>

      <div className="space-y-3">
        {GAZETTE_CHUNKS.map(chunk => {
          const result = results[chunk.id];
          const skipped = chunk.deferredFiles + chunk.failedFiles;
          return (
            <AdminCard key={chunk.id}>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <h3 className="flex items-center gap-2 text-sm font-bold text-text-primary">
                    <Database aria-hidden="true" className="h-4 w-4 text-blue-700" />
                    {chunk.title}
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-500">{chunk.exam}</p>
                  <p className="mt-1 text-xs text-slate-600">
                    {chunk.fileIds.length} files · {chunk.safeFiles} safe ({chunk.safeEntries.toLocaleString()} entries)
                    {skipped > 0 ? ` · ${skipped} skipped (${chunk.deferredFiles} deferred${chunk.failedFiles > 0 ? `, ${chunk.failedFiles} failed to verify` : ''})` : ' · nothing skipped'}
                  </p>
                  {chunk.note ? (
                    <p className="mt-1 text-xs font-medium text-amber-800">{chunk.note}</p>
                  ) : null}
                </div>
                <button
                  type="button"
                  onClick={() => void startChunk(chunk)}
                  disabled={startingId !== null}
                  className={`${primaryBtnCls} shrink-0`}
                >
                  <Play aria-hidden="true" className="mr-1 inline h-3.5 w-3.5" />
                  {startingId === chunk.id ? 'Starting…' : result ? 'Start again' : 'Start chunk'}
                </button>
              </div>
              {result ? (
                <div className="mt-3 rounded-xl border border-teal-200 bg-teal-50 p-3 text-xs text-teal-800">
                  Started at {result.at} — {result.filesAccepted} file(s) accepted
                  {result.mode ? ` · mode: ${result.mode}` : ''}
                  {result.status ? ` · build status: ${result.status}` : ''}. Building in the
                  background; verify a known roll before starting the next chunk.
                </div>
              ) : null}
            </AdminCard>
          );
        })}
      </div>
    </div>
  );
};
