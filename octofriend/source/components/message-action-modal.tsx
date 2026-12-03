import React, { useCallback } from "react";
import { Span } from "paintcannon-react";
import type { UserMessageNode } from "../session-history/index.ts";
import { useAppStore } from "../state.ts";
import { KbShortcutPanel } from "./kb-select/kb-shortcut-panel.tsx";
import type { Item } from "./kb-select/kb-shortcut-select.tsx";
import { Modal } from "./modal.tsx";
import { TerminalFlex } from "./terminal-flex.tsx";
import { useToast } from "./toast.tsx";

export function MessageActionModal({
  message,
  onClose,
}: {
  message: UserMessageNode;
  onClose: () => void;
}) {
  const beginMessageEdit = useAppStore(state => state.beginMessageEdit);
  const showToast = useToast();
  const handleSelect = useCallback(
    (item: Item<"edit" | "back">) => {
      if (item.value === "edit") {
        const result = beginMessageEdit(message);
        if (!result.success) showToast(<Span style={{ color: "red" }}>{result.error}</Span>);
      }
      onClose();
    },
    [beginMessageEdit, message, onClose, showToast],
  );
  return (
    <Modal minWidth={50} onClose={onClose}>
      <TerminalFlex autoFocus style={{ flexDirection: "column" }}>
        <KbShortcutPanel
          header="Message Actions"
          shortcutItems={[
            {
              type: "key",
              mapping: {
                e: { label: "Rewind & edit", value: "edit" },
                b: { label: "Back", value: "back" },
              },
            },
          ]}
          onSelect={handleSelect}
        />
      </TerminalFlex>
    </Modal>
  );
}
