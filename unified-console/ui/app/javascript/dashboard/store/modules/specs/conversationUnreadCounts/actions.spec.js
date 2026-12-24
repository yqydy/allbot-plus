import axios from 'axios';
import { actions } from '../../conversationUnreadCounts';
import types from '../../../mutation-types';

const commit = vi.fn();
global.axios = axios;
vi.mock('axios');

describe('#actions', () => {
  beforeEach(() => {
    commit.mockClear();
    axios.get.mockReset();
  });

  describe('#get', () => {
    it('commits unread counts when API is successful', async () => {
      const payload = {
        all_count: 2,
        inboxes: { 1: '2' },
        labels: { 3: 4 },
        teams: { 5: 6 },
        mentions_count: 7,
        participating_count: 8,
        unattended_count: 9,
        folders: { 10: 11 },
      };
      axios.get.mockResolvedValue({ data: { payload } });

      await actions.get({ commit });

      expect(axios.get).toHaveBeenCalledWith(
        '/api/v1/conversations/unread_counts'
      );
      expect(commit.mock.calls).toEqual([
        [types.SET_CONVERSATION_UNREAD_COUNTS, payload],
      ]);
    });

    it('does not commit when API fails', async () => {
      axios.get.mockRejectedValue({ message: 'Incorrect header' });

      await actions.get({ commit });

      expect(commit).not.toHaveBeenCalled();
    });
  });

  describe('#clear', () => {
    it('clears unread counts', () => {
      actions.clear({ commit });

      expect(commit).toHaveBeenCalledWith(
        types.SET_CONVERSATION_UNREAD_COUNTS,
        {}
      );
    });
  });

  describe('#decrementForConversation', () => {
    it('decrements total/unattended and the inbox count locally', () => {
      actions.decrementForConversation(
        {
          state: {
            allCount: 2,
            inboxes: { 99: 1, 5: 2 },
            labels: {},
            teams: {},
            mentionsCount: 0,
            participatingCount: 0,
            unattendedCount: 2,
            folders: {},
          },
          commit,
        },
        { inboxId: 99 }
      );

      expect(commit).toHaveBeenCalledWith(
        types.SET_CONVERSATION_UNREAD_COUNTS,
        {
          all_count: 1,
          inboxes: { 5: 2 },
          labels: {},
          teams: {},
          mentions_count: 0,
          participating_count: 0,
          unattended_count: 1,
          folders: {},
        }
      );
    });
  });
});
