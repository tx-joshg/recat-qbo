// Account-menu row for the per-user daily digest email. Lives in the avatar
// menu (and the mobile menu) rather than Settings, because Settings is
// admin-only and every role with a membership receives the digest.

import { useEffect, useState } from 'react';
import { digestPreference } from '../lib/api';
import { useApp } from '../state/AppContext';

export default function DigestMenuToggle({ padding }: { padding: string }) {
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
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={enabled}
      onClick={() => void toggle()}
      className="hov-hl"
      title="A morning email with what's waiting and any connection that needs attention, for the companies you can open"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        width: '100%',
        textAlign: 'left',
        border: 'none',
        borderBottom: '1px solid var(--bd2)',
        background: 'none',
        padding,
        fontSize: 14,
        color: 'var(--ink)',
        cursor: 'pointer',
        font: 'inherit',
      }}
    >
      <span>Daily digest email</span>
      <span style={{ fontSize: 12.5, fontWeight: 600, color: enabled ? 'var(--acc)' : 'var(--fnt)' }}>
        {enabled ? 'On' : 'Off'}
      </span>
    </button>
  );
}
