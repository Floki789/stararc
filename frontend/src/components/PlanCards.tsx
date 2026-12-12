import React from 'react';
import { motion } from 'framer-motion';
import { Check, Shield, Sparkles, Globe } from 'lucide-react';
import { useLanguage } from '../contexts/LanguageContext';

export type CanonicalPlanId = 'Free' | 'Nova' | 'Galaxy';

interface PlanData {
  id: CanonicalPlanId;
  name: string;
  priceYearly: string;
  priceValueYearly: number; // In cents (0 for Free)
  currency: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
  color: string; // dark mode accent color
  dayColor: string; // day mode accent color
  bgGradient: string;
  features: string[];
  isPopular?: boolean;
  comingSoon?: boolean;
  buttonText: string;
  yearlyOnly?: boolean;
}

interface PlanCardsProps {
  onPlanSelect?: (planId: string, priceValue: number, interval: 'month' | 'year') => void;
  onLaunchSelect?: (planId: string) => void;
  onGenesisSelect?: () => void;
  loading?: Record<string, boolean>;
  showPricing?: boolean;
  className?: string;
  currentPlan?: string;
  dayMode?: boolean;
}

const PLAN_HIERARCHY: readonly string[] = ['free', 'nova', 'galaxy'];

const PlanCards: React.FC<PlanCardsProps> = ({
  onPlanSelect,
  loading = {},
  showPricing = true,
  className = '',
  currentPlan,
  dayMode = false,
}) => {
  const { t } = useLanguage();
  const billingInterval = 'year';

  const normalizedCurrentPlan = currentPlan ? currentPlan.trim().toLowerCase() : undefined;

  const getPlanTier = (planId: string): number => {
    return PLAN_HIERARCHY.indexOf(planId.trim().toLowerCase());
  };

  const isCurrentPlan = (planId: CanonicalPlanId): boolean => {
    return normalizedCurrentPlan === planId.toLowerCase();
  };

  const isPlanSelectable = (planId: CanonicalPlanId, plan?: PlanData): boolean => {
    if (plan?.comingSoon) return false;
    if (!normalizedCurrentPlan) return true;
    const currentTier = getPlanTier(normalizedCurrentPlan);
    const planTier = getPlanTier(planId);
    if (currentTier === -1) return true;
    return planTier >= currentTier;
  };

  // Canonical 3-tier model: Free, Nova, Galaxy
  const plans: PlanData[] = [
    {
      id: 'Free',
      name: t('plans.free.name'),
      priceYearly: t('plans.free.price'),
      priceValueYearly: 0,
      currency: 'usd',
      description: t('plans.free.description'),
      icon: Shield,
      color: 'text-emerald-400',
      dayColor: 'text-emerald-600',
      bgGradient: 'bg-gradient-to-r from-emerald-500 to-teal-600',
      features: [
        t('plans.free.features.localFirst'),
        t('plans.free.features.familyMembers', { count: 1 }),
        t('plans.free.features.securities', { count: 10 }),
        t('plans.free.features.preciousMetals', { count: 1 }),
        t('plans.free.features.realEstate', { count: 1 }),
        t('plans.free.features.pensionAccounts', { count: 1 }),
        t('plans.free.features.liquidityAccounts', { count: 2 }),
        t('plans.free.features.financialInstitutions', { count: 3 }),
        t('plans.free.features.vaults', { count: 3 }),
        t('plans.free.features.bitcoinSetups', { count: 2 }),
        t('plans.free.features.wallets', { count: 2 }),
        t('plans.free.features.backups', { count: 4 }),
      ],
      buttonText: t('plans.free.button'),
    },
    {
      id: 'Nova',
      name: t('plans.nova.name'),
      priceYearly: '$190',
      priceValueYearly: 19000,
      currency: 'usd',
      description: t('plans.nova.description'),
      icon: Sparkles,
      color: 'text-blue-400',
      dayColor: 'text-blue-600',
      bgGradient: 'bg-gradient-to-r from-blue-500 to-cyan-600',
      isPopular: true,
      yearlyOnly: true,
      features: [
        t('plans.nova.features.cloudSync'),
        t('plans.nova.features.documentScanner'),
        t('plans.nova.features.familyMembers', { count: 2 }),
        t('plans.nova.features.securities', { count: 25 }),
        t('plans.nova.features.preciousMetals', { count: 4 }),
        t('plans.nova.features.realEstate', { count: 2, mortgages: 3 }),
        t('plans.nova.features.pensionAccounts', { count: 4 }),
        t('plans.nova.features.liquidityAccounts', { count: 4 }),
        t('plans.nova.features.financialInstitutions', { count: 5 }),
        t('plans.nova.features.vaults', { count: 7 }),
        t('plans.nova.features.bitcoinSetups', { count: 4 }),
        t('plans.nova.features.wallets', { count: 4 }),
        t('plans.nova.features.backups', { count: 8 }),
      ],
      buttonText: t('plans.nova.button'),
    },
    {
      id: 'Galaxy',
      name: t('plans.galaxy.name'),
      priceYearly: '$390',
      priceValueYearly: 39000,
      currency: 'usd',
      description: t('plans.galaxy.description'),
      icon: Globe,
      color: 'text-purple-400',
      dayColor: 'text-purple-600',
      bgGradient: 'bg-gradient-to-r from-purple-500 to-indigo-600',
      yearlyOnly: true,
      features: [
        t('plans.galaxy.features.cloudSync'),
        t('plans.galaxy.features.documentScanner'),
        t('plans.galaxy.features.familyMembers'),
        t('plans.galaxy.features.securities'),
        t('plans.galaxy.features.preciousMetals'),
        t('plans.galaxy.features.realEstate'),
        t('plans.galaxy.features.pensionAccounts'),
        t('plans.galaxy.features.liquidityAccounts'),
        t('plans.galaxy.features.financialInstitutions'),
        t('plans.galaxy.features.vaults'),
        t('plans.galaxy.features.bitcoinSetups'),
        t('plans.galaxy.features.wallets'),
        t('plans.galaxy.features.backups'),
      ],
      buttonText: t('plans.galaxy.button'),
    },
  ];

  // Bold numbers and "Unlimited"/"Unbegrenzt" in feature strings
  const boldFeature = (text: string) => {
    const parts = text.split(/(\d+|Unlimited|Unbegrenzt)/g);
    return parts.map((part, i) =>
      /^\d+$/.test(part) || part === 'Unlimited' || part === 'Unbegrenzt' ? (
        <strong key={i} className={`font-bold ${dayMode ? 'text-slate-900' : 'text-white'}`}>
          {part}
        </strong>
      ) : (
        part
      )
    );
  };

  const handlePlanClick = (plan: PlanData) => {
    if (onPlanSelect) {
      onPlanSelect(plan.id, plan.priceValueYearly, billingInterval);
    }
  };

  const sharedSections = [
    t('plans.sharedSections.budget'),
    t('plans.sharedSections.balance'),
    t('plans.sharedSections.futurePlanning'),
    t('plans.sharedSections.cockpit'),
    t('plans.sharedSections.login'),
    t('plans.sharedSections.bitcoinMatrix'),
  ];

  return (
    <div className={className}>
      {/* Header Text */}
      <div className="text-center mb-8">
        <p className={`text-lg ${dayMode ? 'text-slate-600' : 'text-gray-400'}`}>
          {t('plans.headerText')}
        </p>
      </div>

      {/* Plans Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-8 place-content-center">
        {plans.map((plan, index) => {
          const IconComponent = plan.icon;
          const isActive = isCurrentPlan(plan.id);
          const selectable = isPlanSelectable(plan.id, plan);
          const isLoading = Boolean(loading[plan.id] || loading[plan.id.toLowerCase()]);

          return (
            <motion.div
              key={plan.id}
              initial={{ opacity: 0, y: 20 }}
              whileInView={{ opacity: 1, y: 0 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.5, delay: index * 0.1 }}
              viewport={{ once: true }}
              className={`${
                dayMode ? 'bg-white border border-slate-200 rounded-xl shadow-xl' : 'card'
              } p-6 text-center relative min-h-[500px] flex flex-col w-full ${
                plan.isPopular ? 'border-2 border-blue-500' : ''
              } ${isActive ? 'border-2 border-blue-500 opacity-75' : ''} ${
                !selectable ? 'opacity-50' : ''
              }`}
            >
              {/* Current Plan Badge */}
              {isActive && (
                <div className="absolute -top-3 left-1/2 transform -translate-x-1/2">
                  <span className="bg-blue-500 text-white px-3 py-1 rounded-full text-xs font-semibold">
                    {t('plans.currentPlan')}
                  </span>
                </div>
              )}

              {/* Popular Badge */}
              {plan.isPopular && !isActive && !plan.comingSoon && (
                <div className="absolute -top-3 left-1/2 transform -translate-x-1/2">
                  <span className="bg-blue-500 text-white px-3 py-1 rounded-full text-xs font-semibold">
                    {t('plans.popular')}
                  </span>
                </div>
              )}

              {/* Coming Soon Badge */}
              {plan.comingSoon && (
                <div className="absolute -top-3 left-1/2 transform -translate-x-1/2">
                  <span className="bg-orange-500 text-white px-3 py-1 rounded-full text-xs font-semibold">
                    {t('plans.comingSoon')}
                  </span>
                </div>
              )}

              {/* Header */}
              <div className="flex-none">
                <div className="flex justify-center mb-3">
                  <IconComponent className={`w-10 h-10 ${dayMode ? plan.dayColor : plan.color}`} />
                </div>

                <h3 className={`text-xl font-bold mb-2 ${dayMode ? 'text-slate-900' : 'text-white'}`}>
                  {plan.name}
                </h3>

                {/* Price */}
                {showPricing && (
                  <div className="mb-2">
                    <p className={`text-3xl font-bold ${dayMode ? plan.dayColor : plan.color}`}>
                      {plan.priceYearly}
                    </p>
                    <p className={`text-sm mt-1 ${dayMode ? 'text-slate-500' : 'text-gray-400'}`}>
                      {plan.priceValueYearly === 0 ? t('plans.freeForever') : t('plans.perYear')}
                    </p>
                    <div className="flex flex-wrap justify-center gap-2 mt-2">
                      {plan.priceValueYearly === 0 ? (
                        <span
                          className={`px-2 py-1 rounded text-xs font-semibold ${
                            dayMode
                              ? 'bg-emerald-100 text-emerald-700'
                              : 'bg-emerald-500/20 text-emerald-300'
                          }`}
                        >
                          {t('plans.localOnly')}
                        </span>
                      ) : (
                        plan.yearlyOnly && (
                          <span
                            className={`px-2 py-1 rounded text-xs font-semibold ${
                              dayMode ? 'bg-blue-100 text-blue-700' : 'bg-blue-500/20 text-blue-400'
                            }`}
                          >
                            {t('plans.annualBilling')}
                          </span>
                        )
                      )}
                    </div>
                  </div>
                )}

                {/* Description */}
                <p
                  className={`text-sm mb-6 px-2 leading-relaxed min-h-[3.5rem] ${
                    dayMode ? 'text-slate-600' : 'text-gray-400'
                  }`}
                >
                  {plan.description}
                </p>
              </div>

              {/* Features - Flexible height */}
              <div className="flex-grow">
                <div
                  className={`border rounded-lg p-3 mb-4 text-left text-sm ${
                    dayMode ? 'border-slate-200' : 'border-gray-600'
                  }`}
                >
                  <div className="space-y-1.5">
                    {sharedSections.map((section, i) => (
                      <div key={i} className="flex items-start gap-2">
                        <Check
                          className={`w-4 h-4 ${
                            dayMode ? plan.dayColor : plan.color
                          } flex-shrink-0 mt-0.5`}
                        />
                        <span
                          className={`leading-relaxed font-bold ${
                            dayMode ? 'text-slate-800' : 'text-gray-300'
                          }`}
                        >
                          {section}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Limit features */}
                <div className="space-y-2 mb-6 text-left text-sm">
                  {plan.features.map((feature, featureIndex) => (
                    <div key={featureIndex} className="flex items-start gap-2">
                      <Check
                        className={`w-4 h-4 ${
                          dayMode ? plan.dayColor : plan.color
                        } flex-shrink-0 mt-0.5`}
                      />
                      <span
                        className={`leading-relaxed ${dayMode ? 'text-slate-700' : 'text-gray-300'}`}
                      >
                        {boldFeature(feature)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Action Button - Fixed at bottom */}
              <div className="flex-none mt-auto">
                {onPlanSelect && (
                  <button
                    type="button"
                    onClick={() => handlePlanClick(plan)}
                    disabled={isLoading || isActive || !selectable}
                    className={`w-full py-3 text-sm font-semibold rounded-lg transition-all duration-200 ${
                      isActive
                        ? dayMode
                          ? 'bg-slate-300 cursor-not-allowed text-slate-600'
                          : 'bg-gray-500 cursor-not-allowed text-white'
                        : !selectable
                          ? dayMode
                            ? 'bg-slate-200 cursor-not-allowed text-slate-500'
                            : 'bg-gray-600 cursor-not-allowed text-white'
                          : `${plan.bgGradient} hover:shadow-lg transform hover:scale-105 text-white`
                    } ${isLoading ? 'opacity-50 cursor-not-allowed' : ''}`}
                  >
                    {isActive
                      ? t('plans.activePlan')
                      : !selectable
                        ? plan.comingSoon
                          ? t('plans.comingSoon')
                          : t('plans.notAvailable')
                        : isLoading
                          ? t('plans.loading')
                          : plan.buttonText}
                  </button>
                )}
              </div>
            </motion.div>
          );
        })}
      </div>
    </div>
  );
};

export default PlanCards;
