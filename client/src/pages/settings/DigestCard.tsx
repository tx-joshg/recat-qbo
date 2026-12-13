// Settings — "Daily digest" card. Per-user switch for the morning email that
// lists transactions waiting and connections needing attention in the
// companies this user can open. Shown to every role.

import { useEffect, useState } from 'react';
import { ToggleSwitch } from '../../components/ui';
import { digestPreference } from '../../lib/api';
import { useApp } from '../../state/AppContext';

export default function DigestCard() {
  const { toast } = useApp();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    digestPreference.get()
      .then((r) => { if (live) setEnabled(r.enabled); })
      .catch(() => { if (live) setEnabled(null); });
    return () => { live = false; };
  }, []);

  const toggle = async () => {
    if (enabled === null || saving) return;
    const next = !enabled;
    setSaving(true);
    setEnabled(next);
    try {
      await digestPreference.save(next);
      toast(next ? 'Daily digest on' : 'Daily digest off');
    } catch {
      setEnabled(!next);
      toast("Couldn't save your digest setting");
    } finally {
      setSaving(false);
    }
  };

  if (enabled === null) return null;

  return (
    <div
      style={{
        border: '1px solid var(--bd2)',
        borderRadius: 10,
        background: 'var(--card)',
        padding: '20px 24px',
        display: 'flex',
        alignItems: 'center',
        gap: 16,
        boxShadow: '0 1px 6px rgba(60,55,45,.05)',
      }}
    >
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: 15, fontWeight: 600 }}>Daily digest</div>
        <div style={{ fontSize: 13.5, color: 'var(--mut)', marginTop: 3, lineHeight: 1.5 }}>
          A morning email with what's waiting to be categorized and any QuickBooks connection that needs
          attention, for the companies you can open.
        </div>
      </div>
      <ToggleSwitch on={enabled} onToggle={() => void toggle()} />
    </div>
  );
}
