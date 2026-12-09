import type { ArticleRepository } from '../repositories/article.repository.js';
import type { CategoryRepository } from '../repositories/category.repository.js';
import type { FeedRepository } from '../repositories/feed.repository.js';
import type { MetricsRepository, SyncRunRepository } from '../repositories/settings.repository.js';

export class StatsService {
	constructor(
		private articleRepo: ArticleRepository,
		private feedRepo: FeedRepository,
		private categoryRepo: CategoryRepository,
		private syncRunRepo: SyncRunRepository,
		private metricsRepo: MetricsRepository,
	) {}

	async getStats(userId: string) {
		const [totalFeeds, totalCategories, totalArticles, totalRead, recentSyncRuns, dailyMetrics] =
			await Promise.all([
				typeof this.feedRepo.countByUser === 'function'
					? this.feedRepo.countByUser(userId)
					: this.feedRepo.findAllByUser(userId).then((feeds) => feeds.length),
				typeof this.categoryRepo.countByUser === 'function'
					? this.categoryRepo.countByUser(userId)
					: this.categoryRepo.findAllByUser(userId).then((categories) => categories.length),
				this.articleRepo.countByScope({ userId }),
				this.articleRepo.countReadByScope({ userId }),
				this.syncRunRepo.findRecentByUser(userId, 10),
				this.metricsRepo.getDailyMetrics(userId, 30),
			]);
		const totalUnread = Math.max(0, totalArticles - totalRead);

		return {
			totalUnread,
			totalRead,
			totalFeeds,
			totalCategories,
			recentSyncRuns,
			dailyMetrics,
		};
	}
}
