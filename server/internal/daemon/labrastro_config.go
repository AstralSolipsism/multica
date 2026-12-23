package daemon

func loadLabrastroConfig() (Config, error) {
	// Plan-quota collectors (ZenMux removed in OL-1205 scenario 3).
	kimiQuotaInterval, err := durationFromEnv("MULTICA_KIMI_QUOTA_POLL_INTERVAL", defaultPlanQuotaPollInterval)
	if err != nil {
		return Config{}, err
	}
	ompQuotaInterval, err := durationFromEnv("MULTICA_OMP_QUOTA_POLL_INTERVAL", defaultPlanQuotaPollInterval)
	if err != nil {
		return Config{}, err
	}
	return Config{
		PlanQuotaKimiInterval: kimiQuotaInterval,
		PlanQuotaOmpInterval:  ompQuotaInterval,
	}, nil
}
