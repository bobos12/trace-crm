# Trace CRM: the website

Everything you see and click in the CRM. It talks to the server in `apps/api` through `/api/*`.

```bash
npm install
npm run dev        # http://localhost:3000 (expects the API at API_URL in .env.local)
npm run build      # production build
npm run lint
```

How the folders are organized, and where to change what: see the project map in the main
[README](../../README.md).
