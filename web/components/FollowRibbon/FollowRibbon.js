import { StatusRibbon } from 'symbiote-ui/ui/display';
import { events } from '../../explorer-context.js';
import css from './FollowRibbon.css.js';

export class FollowRibbon extends StatusRibbon {
  initCallback() {
    super.initCallback();
    this.eventTarget = events;
  }
}

FollowRibbon.rootStyles = css;
FollowRibbon.reg('follow-ribbon');

