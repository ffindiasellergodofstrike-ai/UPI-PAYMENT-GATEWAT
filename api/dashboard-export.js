import { settings } from '../server/config.mjs';
import { requireSameOrigin, requireSession } from '../server/dashboard.mjs';
import { exportFile, exportOptions } from '../server/dashboard-export.mjs';
import { paymentStore, problem } from '../server/payments.mjs';

export function dashboardExport(readOrders = () => paymentStore(settings()).orders()) {
  return async function handler(req, res) {
    res.setHeader('cache-control', 'private, no-store');
    try {
      if (req.method !== 'POST') throw problem(405, 'Method not allowed');
      requireSameOrigin(req);
      const now = Date.now();
      requireSession(req, now);
      const options = exportOptions(req.body);
      const file = await exportFile(await readOrders(), options, now);
      res.setHeader('content-type', file.type);
      res.setHeader('content-disposition', 'attachment; filename="' + file.name + '"');
      res.setHeader('x-export-count', String(file.count));
      return res.status(200).send(file.data);
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.status ? error.message : 'Export failed. Please try again.' });
    }
  };
}

export default dashboardExport();
