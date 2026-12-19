import { inspectModel } from './geometryTools';

self.onmessage = ({ data }) => {
  try {
    self.postMessage(inspectModel(data.tree, data.parameters, data.points));
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'Invalid geometry' });
  }
};
