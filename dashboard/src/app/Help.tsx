import { Dialog, DialogContent } from '@/components/arc/dialog/dialog';
import { ShortcutList } from '@/components/arc/shortcut-recorder/shortcut-recorder';
import { mainRegion, useReturnFocus } from './focus';

const GROUPS = [
  { label: 'Work', items: [
    { label: 'Next item, feature or project', shortcut: 'j' },
    { label: 'Previous item, feature or project', shortcut: 'k' },
    { label: 'Open the focused row', shortcut: 'enter', keywords: 'open row feature project task' },
    { label: 'Approve and merge (press twice)', shortcut: 'a', keywords: 'approve merge' },
    { label: 'Write to the open task', shortcut: 'r', keywords: 'guidance answer note redirect' },
    { label: 'New AI task', shortcut: 'n' },
  ] },
  { label: 'Anywhere', items: [
    { label: 'Close the open panel or dialog, back to its row', shortcut: 'escape', keywords: 'close back' },
    { label: 'Keyboard shortcuts', shortcut: 'shift+/', keywords: 'help question mark' },
  ] },
];

export function Help({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  useReturnFocus(open, mainRegion);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Keyboard shortcuts" description="Single keys work when no text field has focus.">
        <ShortcutList groups={GROUPS} searchable={false} />
      </DialogContent>
    </Dialog>
  );
}
