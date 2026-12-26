import { SHORTCUT_SECTIONS, SHORTCUTS_FOOTNOTE } from '../shortcutsHelp';

/**
 * Toolbar "?" icon. Hovering or focusing it (Tab) shows every gesture, key and
 * command; CSS-only, so it never steals focus or blocks the canvas.
 */
export function ShortcutsHelp() {
  return (
    <div className="cm-help">
      <button
        type="button"
        className="cm-help-trigger"
        aria-label="Shortcuts and commands"
        aria-describedby="cm-help-popover"
      >
        ?
      </button>
      <div id="cm-help-popover" role="tooltip" className="cm-help-popover">
        {SHORTCUT_SECTIONS.map((section) => (
          <section key={section.id} className="cm-help-section">
            <h3 className="cm-help-title">{section.title}</h3>
            <dl className="cm-help-list">
              {section.items.map((item) => (
                <div key={item.keys} className="cm-help-row">
                  <dt>
                    <kbd>{item.keys}</kbd>
                  </dt>
                  <dd>{item.action}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
        <p className="cm-help-foot">{SHORTCUTS_FOOTNOTE}</p>
      </div>
    </div>
  );
}
