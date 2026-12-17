import { library as upstream } from '@openuidev/intelligent-ui-library';
import { actions } from './actions';
import { MapMarker, MapView } from './components/map/map';
import { SearchImage } from './components/search-image';

export const library = upstream.extend({
  components: {
    add: [SearchImage, MapView, MapMarker],
    remove: ['HtmlView', 'YouTube'],
  },
  actions: { add: actions },
});
