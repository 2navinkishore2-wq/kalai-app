import { useEffect, useMemo, useState } from 'react';
import { Plus, Save, Truck } from 'lucide-react';
import { useApp } from '../store/AppContext';
import type { SkFlexFrameVariant, SkFlexRatesConfig } from '../lib/types';
import {
  SK_FLEX_FRAME_VARIANTS,
  SK_FLEX_RATE_PRODUCTS,
  normalizeSkFlexRates,
  skFlexFrameKey
} from '../lib/skflex';
import { loadSkFlexRates, saveSkFlexRates, verifySkFlexRates } from '../services/skflex';
import { formatINR } from '../lib/format';
import { Button, Card, Field, Input, SectionNote, Pill, useToast } from '../components/ui';

const PRODUCT_LABELS: Record<(typeof SK_FLEX_RATE_PRODUCTS)[number], { en: string; ta: string }> = {
  FLEX: { en: 'Flex', ta: 'ஃபிளக்ஸ்' },
  STAR: { en: 'Star', ta: 'ஸ்டார்' },
  SUNPACK: { en: 'Sunpack', ta: 'சன்பேக்' },
  VINYL: { en: 'Vinyl', ta: 'வினைல்' }
};

interface FrameDraft {
  key: string;
  label: string;
  width: number;
  height: number;
  prices: Record<SkFlexFrameVariant, string>;
}

interface Draft {
  rates: Record<(typeof SK_FLEX_RATE_PRODUCTS)[number], string>;
  frames: FrameDraft[];
}

const blankPrices = (): Record<SkFlexFrameVariant, string> => ({ Beeding: '', '1 Inch': '', '1.5 Inch': '', '2 Inch': '' });

function toDraft(config: SkFlexRatesConfig): Draft {
  return {
    rates: {
      FLEX: String(config.rates.FLEX ?? ''),
      STAR: String(config.rates.STAR ?? ''),
      SUNPACK: String(config.rates.SUNPACK ?? ''),
      VINYL: String(config.rates.VINYL ?? '')
    },
    frames: config.frames.map((row) => {
      const prices = blankPrices();
      for (const variant of SK_FLEX_FRAME_VARIANTS) {
        const value = row.prices[variant];
        prices[variant] = value == null ? '' : String(value);
      }
      return { key: row.key, label: row.label, width: row.width, height: row.height, prices };
    })
  };
}

function numberOrBlank(value: string): number | undefined {
  const raw = value.trim();
  if (raw === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : Number.NaN;
}

/**
 * Products & Rates → SK Flex — Expense Rates.
 *
 * This section is deliberately separate from the KALAI DIGITAL selling rates:
 * editing it never changes what a customer is charged, and saved supplier
 * expenses keep the rate that was used at the time.
 */
export function SkFlexRatesCard({ canEdit }: { canEdit: boolean }) {
  const app = useApp();
  const toast = useToast();
  const [draft, setDraft] = useState<Draft>(() => toDraft(app.skflexRates));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [savedAt, setSavedAt] = useState('');
  const [addSize, setAddSize] = useState({ width: '', height: '' });
  const [addError, setAddError] = useState('');

  useEffect(() => {
    if (!dirty) setDraft(toDraft(app.skflexRates));
  }, [app.skflexRates, dirty]);

  const savedConfig = useMemo(() => normalizeSkFlexRates(app.skflexRates), [app.skflexRates]);

  const changeRate = (key: (typeof SK_FLEX_RATE_PRODUCTS)[number], value: string) => {
    setDraft((d) => ({ ...d, rates: { ...d.rates, [key]: value } }));
    setDirty(true);
    setSavedAt('');
    setError('');
  };

  const changeFrame = (key: string, variant: SkFlexFrameVariant, value: string) => {
    setDraft((d) => ({
      ...d,
      frames: d.frames.map((row) => (row.key === key ? { ...row, prices: { ...row.prices, [variant]: value } } : row))
    }));
    setDirty(true);
    setSavedAt('');
    setError('');
  };

  const addFrameSize = () => {
    setAddError('');
    const width = Number(addSize.width);
    const height = Number(addSize.height);
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
      setAddError('Enter a width and height greater than zero.');
      return;
    }
    const key = skFlexFrameKey(width, height);
    if (draft.frames.some((row) => row.key === key)) {
      setAddError(`${width}×${height} is already in the list. Enter its prices in that row.`);
      return;
    }
    setDraft((d) => ({
      ...d,
      frames: [...d.frames, { key, label: `${width}×${height}`, width, height, prices: blankPrices() }]
    }));
    setDirty(true);
    setAddSize({ width: '', height: '' });
  };

  const save = async () => {
    setError('');
    if (!canEdit) return setError('Only the owner account can change SK Flex rates.');
    const frames: SkFlexRatesConfig['frames'] = [];
    for (const row of draft.frames) {
      const prices: Partial<Record<SkFlexFrameVariant, number>> = {};
      for (const variant of SK_FLEX_FRAME_VARIANTS) {
        const value = numberOrBlank(row.prices[variant]);
        if (value === undefined) continue;
        if (!Number.isFinite(value) || value < 0) {
          return setError(`Enter a valid price for ${row.label} · ${variant}, or leave it blank. Nothing was saved.`);
        }
        prices[variant] = value;
      }
      frames.push({ key: row.key, label: row.label, width: row.width, height: row.height, prices });
    }
    for (const key of SK_FLEX_RATE_PRODUCTS) {
      const raw = draft.rates[key].trim();
      if (raw === '') return setError(`Enter the SK Flex ₹/sq.ft rate for ${PRODUCT_LABELS[key].en}. Nothing was saved.`);
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0) {
        return setError(`Enter a valid ₹/sq.ft rate for ${PRODUCT_LABELS[key].en}. Nothing was saved.`);
      }
    }
    const config: SkFlexRatesConfig = {
      id: 'rates',
      rates: {
        FLEX: Number(draft.rates.FLEX),
        STAR: Number(draft.rates.STAR),
        SUNPACK: Number(draft.rates.SUNPACK),
        VINYL: Number(draft.rates.VINYL)
      },
      frames
    };
    setSaving(true);
    try {
      await saveSkFlexRates(app.service, config, app.user);
      const problems = await verifySkFlexRates(app.service, config);
      if (problems.length > 0) {
        setError(`The rates were sent but could not be confirmed (${problems.join('; ')}). Check the connection and save again.`);
        return;
      }
      const reloaded = await loadSkFlexRates(app.service);
      setDraft(toDraft(reloaded));
      setDirty(false);
      setSavedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
      toast('SK Flex expense rates saved', 'success');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card
      title={
        <span>
          <Truck size={16} style={{ verticalAlign: -3, marginRight: 6 }} />
          SK Flex — Expense Rates / <span lang="ta">SK ஃபிளக்ஸ் செலவு விலை</span>
        </span>
      }
      subtitle="What SK Flex charges KALAI DIGITAL. These are production costs, not customer selling rates."
      right={canEdit ? <Pill tone="gold">Supplier cost</Pill> : <Pill tone="neutral">View only</Pill>}
    >
      <SectionNote tone="warn">
        These rates are independent of the customer selling rates above. Editing them never changes a customer price, and every saved
        supplier expense keeps the rate that was actually used.
      </SectionNote>

      <div className="grid grid-4" style={{ marginTop: 10 }}>
        {SK_FLEX_RATE_PRODUCTS.map((key) => (
          <div key={key} style={{ background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 10, padding: '10px 12px' }}>
            <div style={{ fontWeight: 700, marginBottom: 6 }}>
              {PRODUCT_LABELS[key].en} <span className="muted small" style={{ fontWeight: 500 }}>{PRODUCT_LABELS[key].ta}</span>
            </div>
            <Field label="SK Flex rate (₹/sq.ft)" required>
              <Input
                type="number"
                min={0}
                step="any"
                inputMode="decimal"
                value={draft.rates[key]}
                disabled={!canEdit}
                onChange={(e) => changeRate(key, e.target.value)}
              />
            </Field>
            <div className="cell-sub" style={{ marginTop: 6 }}>Saved: {formatINR(savedConfig.rates[key])}/sq.ft</div>
          </div>
        ))}
      </div>

      <div className="divider" />

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
        <div>
          <div style={{ fontWeight: 700, fontSize: 13 }}>Fixed photo-frame prices</div>
          <div className="cell-sub">Blank means the price was NOT supplied — it is never treated as ₹0.</div>
        </div>
        <Pill tone="neutral">{draft.frames.length} sizes</Pill>
      </div>

      <div className="table-wrap">
        <table className="tbl">
          <thead>
            <tr>
              <th>Frame size (in)</th>
              {SK_FLEX_FRAME_VARIANTS.map((variant) => (
                <th key={variant} className="num">{variant}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {draft.frames.map((row) => (
              <tr key={row.key}>
                <td><div className="cell-main">{row.width} × {row.height}</div></td>
                {SK_FLEX_FRAME_VARIANTS.map((variant) => (
                  <td key={variant} className="num" style={{ minWidth: 96 }}>
                    <Input
                      type="number"
                      min={0}
                      step="any"
                      inputMode="decimal"
                      aria-label={`${row.label} ${variant} price`}
                      placeholder="—"
                      value={row.prices[variant]}
                      disabled={!canEdit}
                      onChange={(e) => changeFrame(row.key, variant, e.target.value)}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {canEdit ? (
        <div className="row" style={{ marginTop: 12, gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <Field label="Add a missing size — width (in)">
            <Input type="number" min={0} step="any" value={addSize.width} onChange={(e) => setAddSize({ ...addSize, width: e.target.value })} style={{ width: 130 }} />
          </Field>
          <Field label="Height (in)">
            <Input type="number" min={0} step="any" value={addSize.height} onChange={(e) => setAddSize({ ...addSize, height: e.target.value })} style={{ width: 130 }} />
          </Field>
          <Button variant="secondary" onClick={addFrameSize}><Plus size={15} /> Add size</Button>
          <span className="muted small">Leave any variant blank until SK Flex supplies its price.</span>
        </div>
      ) : null}
      {addError ? <div className="form-error" style={{ marginTop: 8 }}>{addError}</div> : null}

      <div className="row" style={{ marginTop: 12, gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <Button onClick={() => void save()} loading={saving} disabled={!canEdit || !dirty}>
          <Save size={15} /> Save SK Flex rates
        </Button>
        {dirty ? <span className="muted small">Unsaved changes</span> : <span className="muted small">Rates are saved with this account and sync to Windows and Android.</span>}
      </div>
      {savedAt ? <SectionNote tone="success">Saved at {savedAt}. New supplier expenses use these values; saved expenses keep their original cost.</SectionNote> : null}
      {error ? <div className="form-error" style={{ marginTop: 8 }}>{error}</div> : null}
    </Card>
  );
}
