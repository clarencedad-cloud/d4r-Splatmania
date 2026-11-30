import { BooleanInput, Button, Container, Label, NumericInput } from '@playcanvas/pcui';

import { Events } from '../events';
import type { ScanPath } from '../scan-path';
import { Splat } from '../splat';
import { i18n } from './localization';

// The scan path as a child row of its layer in the splat list
// (src/scan-path.ts): name and length, eye, delete. A click on the name opens
// the distance selection - what lies far from (or near) the walked path.
class ScanPathRow extends Container {
    constructor(events: Events, splat: Splat) {
        super({ class: 'scan-path-row', hidden: true });

        const head = new Container({ class: 'scan-path-head' });
        const text = new Label({ class: 'scan-path-text' });
        i18n.bindDom(text.dom, 'sm.scan-path.row-tip', 'title');
        const eye = document.createElement('span');
        eye.classList.add('scan-path-eye');
        i18n.bindDom(eye, 'sm.scan-path.visibility-tip', 'title');
        const remove = document.createElement('span');
        remove.classList.add('scan-path-remove');
        remove.textContent = '✕';
        i18n.bindDom(remove, 'sm.scan-path.remove-tip', 'title');
        head.append(text);
        head.dom.appendChild(eye);
        head.dom.appendChild(remove);
        this.append(head);

        const body = new Container({ class: 'scan-path-body', hidden: true });
        const distRow = new Container({ class: 'scan-path-line' });
        const distLabel = new Label({ text: i18n.t('sm.scan-path.distance') });
        const dist = new NumericInput({ min: 0.05, precision: 2, step: 0.1, value: 2, class: 'scan-path-number' });
        const flatLabel = new Label({ text: i18n.t('sm.scan-path.horizontal') });
        i18n.bindDom(flatLabel.dom, 'sm.scan-path.horizontal-tip', 'title');
        const flat = new BooleanInput({ value: true });
        distRow.append(distLabel);
        distRow.append(dist);
        distRow.append(flatLabel);
        distRow.append(flat);
        const buttons = new Container({ class: 'scan-path-line' });
        const far = new Button({ text: i18n.t('sm.scan-path.select-far'), class: 'scan-path-button' });
        const near = new Button({ text: i18n.t('sm.scan-path.select-near'), class: 'scan-path-button' });
        i18n.bindDom(far.dom, 'sm.scan-path.select-far-tip', 'title');
        i18n.bindDom(near.dom, 'sm.scan-path.select-near-tip', 'title');
        buttons.append(far);
        buttons.append(near);
        const message = new Label({ class: 'scan-path-message' });
        body.append(distRow);
        body.append(buttons);
        body.append(message);
        this.append(body);

        const select = async (farAway: boolean) => {
            const n = await events.invoke('scanPath.selectByDistance', splat, dist.value, farAway, flat.value);
            message.text = i18n.t('sm.common.selected-splats', { count: n });
        };
        far.on('click', () => select(true));
        near.on('click', () => select(false));

        text.dom.addEventListener('click', () => {
            body.hidden = !body.hidden;
            this.class[body.hidden ? 'remove' : 'add']('open');
        });
        eye.addEventListener('click', () => {
            const path = events.invoke('scanPath.get', splat) as ScanPath;
            if (path) events.fire('scanPath.setVisible', splat, !path.visible);
        });
        remove.addEventListener('click', () => events.fire('scanPath.remove', splat));

        const sync = () => {
            const path = events.invoke('scanPath.get', splat) as ScanPath | null;
            this.hidden = !path;
            if (!path) return;
            const length = events.invoke('scanPath.length', splat) as number;
            text.text = `↳ ${path.name} · ${length.toFixed(0)} m`;
            eye.textContent = path.visible ? '◉' : '○';
            this.class[path.visible ? 'remove' : 'add']('off');
        };
        events.on('scanPath.changed', (s: Splat) => s === splat && sync());
        sync();
    }
}

export { ScanPathRow };
