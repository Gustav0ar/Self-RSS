import { FeedViewCore, type FeedViewProps, type ReaderSlotProps } from './feed-view-core';
import { ReaderPane } from './reader-pane';

function renderStaticReader(props: ReaderSlotProps) {
	return <ReaderPane {...props} />;
}

/** Feed view with statically bound ReaderPane (used by direct callers and synchronous unit tests). */
export function FeedView(props: FeedViewProps) {
	return <FeedViewCore {...props} renderReader={renderStaticReader} />;
}
