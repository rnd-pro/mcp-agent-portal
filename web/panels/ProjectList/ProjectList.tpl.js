import { tPortal } from '../../common/localization.js';

export default`
<div itemize="projects" item-tag="pg-project-item"></div>
<sn-empty-state ref="emptyMsg">${tPortal('projectList.empty')}</sn-empty-state>
`;
