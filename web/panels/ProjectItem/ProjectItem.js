import { Symbiote } from "@symbiotejs/symbiote";
import cssLocal from "./ProjectItem.css.js";
import { sharedUiStyles as cssShared } from "symbiote-ui/ui/helpers";
import "symbiote-ui/ui/display";
import "symbiote-ui/ui/surface";
import template from "./ProjectItem.tpl.js";

export class ProjectItem extends Symbiote {
  init$ = { prefix: "", projectName: "", projectPath: "" };

  renderCallback() {
    this.sub("prefix", (e) => {
      this.ref.link.href = e ? `${e}/` : "#";
    });
  }
}

ProjectItem.template = template;
ProjectItem.rootStyles = cssShared + cssLocal;
ProjectItem.reg("pg-project-item");
