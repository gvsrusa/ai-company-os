/* global document, location, innerWidth */
// MOCKUP helper: injects the Direction B sidebar and applies ?state=empty &role=auditor &more=open.
// Not production code. Sample content is illustrative mockup copy.
const q = new URLSearchParams(location.search);
const root = document.documentElement;
if (q.get('state')) root.dataset.state = q.get('state');
if (q.get('role')) root.dataset.role = q.get('role');
const host = document.getElementById('side');
const here = host.dataset.current; // home | approvals | company
const empty = q.get('state') === 'empty';
const auditor = q.get('role') === 'auditor';
const cur = (k, v = 'page') => (here === k ? ` aria-current="${v}"` : '');
const where = { home: 'Home', approvals: 'Approvals', company: 'Acme' }[here];
const waiting = empty || auditor ? '' : '<span class="vr-count due">2 waiting for you</span>';
host.innerHTML = `
<details class="b-nav" ${innerWidth >= 1024 || q.get('menu') === 'open' ? 'open' : ''}>
  <summary><span><span class="sr-only">Current page: </span>${where}</span><span>Menu ▾</span></summary>
  <div class="b-nav-body">
    <a class="b-org" href="#">Alpha Labs <small>${auditor ? 'Auditor' : 'Owner'} · switch</small></a>
    <nav aria-label="Workspace"><ul>
      <li><a href="b-home.html"${cur('home')}>Home</a></li>
      <li><a href="b-approvals.html"${cur('approvals')}>Approvals ${waiting}</a></li>
      <li><a href="#">Operations</a></li>
    </ul></nav>
    <nav aria-label="Companies">
      <p class="label">Companies</p>
      <ul>
        <li><a href="b-company.html"${cur('company', 'location')}>Acme</a>
          ${
            here === 'company'
              ? `<ul class="b-tree">
            <li><a href="#" aria-current="page">Overview</a></li>
            <li><a href="#">AI employees</a></li>
            <li><a href="#">Knowledge</a></li>
            <li><a href="#">Cross-team requests</a></li>
            <li><a href="#">Incidents</a></li>
            <li><details class="b-more" ${q.get('more') === 'open' ? 'open' : ''}><summary>More sections</summary><ul>
              <li><a href="#">Portfolio</a></li>
              <li><a href="#">Find an API</a></li>
              <li><a href="#">Design systems</a></li>
              <li><a href="#">Blueprints</a></li>
              <li><a href="#">Integrations</a></li>
              <li><a href="#">Worker pools</a></li>
              <li><a href="#">Secrets</a></li>
            </ul></details></li>
          </ul>`
              : ''
          }
        </li>
        <li><a href="#">Payments Co</a></li>
      </ul>
    </nav>
    <div class="b-user"><span>${auditor ? 'Carol Audit' : 'Alice Alpha'}</span><button type="button">Sign out</button></div>
  </div>
</details>`;
