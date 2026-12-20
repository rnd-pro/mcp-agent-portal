import { Symbiote } from "@symbiotejs/symbiote";
import { state, events } from "../../dashboard-state.js";
import { sharedUiStyles as cssShared } from "symbiote-ui/ui/helpers";
import "symbiote-ui/ui/display";
import template from "./ProjectList.tpl.js";
import "../ProjectItem/ProjectItem.js";

export class ProjectList extends Symbiote {
  init$ = { projects: [], hasProjects: false };
  _teardown = new AbortController();

  initCallback() {
    events.addEventListener("projects-updated", /** @param {CustomEvent} evt */ (evt) => {
      this.$.projects = evt.detail;
      this.$.hasProjects = evt.detail.length > 0;
    }, { signal: this._teardown.signal });
    this.$.projects = state.projects;
    this.$.hasProjects = state.projects.length > 0;
  }

  destroyCallback() {
    this._teardown.abort();
  }

  renderCallback() {
    this.sub("hasProjects", (has) => {
      this.ref.emptyMsg.hidden = has;
    });
  }
}

ProjectList.template = template;
ProjectList.rootStyles = cssShared;
ProjectList.reg("pg-project-list");
