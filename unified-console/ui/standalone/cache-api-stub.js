import ApiClient from 'dashboard/api/ApiClient';

// The preview has no Rails/IndexedDB cache lifecycle. Always fetch from the
// mock API so inboxes, labels, teams and agents resolve immediately.
export default class CacheEnabledApiClient extends ApiClient {
  get() {
    return this.getFromNetwork();
  }

  getFromNetwork() {
    return window.axios.get(this.url);
  }

  // eslint-disable-next-line class-methods-use-this
  extractDataFromResponse(response) {
    return response.data.payload;
  }

  // eslint-disable-next-line class-methods-use-this
  marshallData(dataToParse) {
    return { data: { payload: dataToParse } };
  }

  // eslint-disable-next-line class-methods-use-this
  async validateCacheKey() {
    return false;
  }

  refetchAndCommit() {
    return this.getFromNetwork();
  }
}
