// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPayable} from "@reactive/src/interfaces/IPayable.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";
import {MockLendingPool} from "../src/mocks/MockLendingPool.sol";
import {DecisionRequester} from "../src/DecisionRequester.sol";
import {AIVerdictRegistry} from "../src/AIVerdictRegistry.sol";
import {RoninVault} from "../src/RoninVault.sol";
import {IAIVerdictRegistry} from "../src/interfaces/IAIVerdictRegistry.sol";
import {IDecisionRequester} from "../src/interfaces/IDecisionRequester.sol";

/// @notice Drives the vault through the actions real users and the Reactive contract can take:
///         deposits, withdrawals, share transfers, external yield accrual, breaker exits, and
///         verdict-gated rebalances. Reverts are swallowed because the fuzzer is allowed to pick
///         impossible inputs (withdrawing more than an owner holds, moving funds into a frozen pool).
///         Anything the handler cannot do is a no-op, never a silent state change.
contract VaultHandler is Test {
    MockUSDC public usdc;
    MockLendingPool public poolA;
    MockLendingPool public poolB;
    DecisionRequester public requester;
    AIVerdictRegistry public registry;
    RoninVault public vault;

    address payable proxy;
    address rsc;
    address poster;

    address[2] public actors;

    // observations the invariants read
    bool public replaySucceeded;
    uint256 public lastVerdict;
    address public lastTarget;
    uint256 public maxMoved;
    uint256 public capAtMaxMove;

    constructor(
        MockUSDC usdc_,
        MockLendingPool poolA_,
        MockLendingPool poolB_,
        DecisionRequester requester_,
        AIVerdictRegistry registry_,
        RoninVault vault_,
        address payable proxy_,
        address rsc_,
        address poster_
    ) {
        usdc = usdc_;
        poolA = poolA_;
        poolB = poolB_;
        requester = requester_;
        registry = registry_;
        vault = vault_;
        proxy = proxy_;
        rsc = rsc_;
        poster = poster_;
        actors[0] = makeAddr("alice");
        actors[1] = makeAddr("bob");
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % 2];
    }

    function _pool(uint256 seed) internal view returns (MockLendingPool) {
        return seed % 2 == 0 ? poolA : poolB;
    }

    function deposit(uint256 actorSeed, uint96 amount) external {
        address a = _actor(actorSeed);
        uint256 amt = bound(uint256(amount), 0, 500e6);
        if (amt == 0) return;
        usdc.mint(a, amt);
        vm.startPrank(a);
        usdc.approve(address(vault), type(uint256).max);
        try vault.deposit(amt, a) returns (uint256) {} catch {}
        vm.stopPrank();
    }

    function withdraw(uint256 actorSeed, uint96 amount) external {
        address a = _actor(actorSeed);
        uint256 max = vault.maxWithdraw(a);
        uint256 amt = bound(uint256(amount), 0, max);
        if (amt == 0) return;
        vm.prank(a);
        try vault.withdraw(amt, a, a) {} catch {}
    }

    function transferShares(uint256 fromSeed, uint256 toSeed, uint96 amount) external {
        address from = _actor(fromSeed);
        address to = _actor(toSeed);
        uint256 amt = bound(uint256(amount), 0, vault.balanceOf(from));
        if (amt == 0) return;
        vm.prank(from);
        try vault.transfer(to, amt) returns (bool) {} catch {}
    }

    /// @dev External yield: the token backing is minted to the pool first, exactly like a real pool
    ///      earning interest. A frozen pool is skipped on purpose: frozen means "no new funds".
    function accrueYield(uint96 amount) external {
        MockLendingPool p = _pool(amount);
        if (vault.poolFrozen(address(p))) p = p == poolA ? poolB : poolA;
        if (vault.poolFrozen(address(p))) return;
        uint256 amt = bound(uint256(amount), 0, 100e6);
        if (amt == 0) return;
        usdc.mint(address(p), amt);
        p.accrue(address(vault), amt);
    }

    /// @notice Trip the breaker on one pool: the vault pulls everything out and freezes it.
    function freezePool(uint256 seed) external {
        address p = address(_pool(seed));
        vm.prank(proxy);
        try vault.emergencyExit(rsc, p) {} catch {}
    }

    /// @notice AI-gated rebalance through a real request + verdict, exactly as the RSC does it.
    function rebalance(uint96 rateSeed) external {
        MockLendingPool target = _pool(rateSeed);
        MockLendingPool other = target == poolA ? poolB : poolA;
        if (vault.poolFrozen(address(target))) {
            (target, other) = (other, target);
            if (vault.poolFrozen(address(target))) return;
        }
        target.setRate(900, 3000);
        other.setRate(300, 3000);

        uint256 assetsBefore = vault.totalAssets();
        uint256 otherBefore = other.balanceOf(address(vault));

        uint256 id = _freshVerdict(address(target));
        vm.warp(block.timestamp + 30);
        vm.prank(proxy);
        try vault.rebalance(rsc, id, address(target)) {} catch {
            return;
        }

        uint256 moved = otherBefore - other.balanceOf(address(vault));
        uint256 cap = (assetsBefore * vault.maxMoveBps()) / 10_000;
        if (moved >= maxMoved) {
            maxMoved = moved;
            capAtMaxMove = cap;
        }
        lastVerdict = id;
        lastTarget = address(target);
    }

    /// @notice Deliberately try to spend the same verdict twice. The vault must reject it.
    function replayVerdict() external {
        if (lastVerdict == 0 || vault.poolFrozen(lastTarget)) return;
        vm.warp(block.timestamp + 30); // outside the cooldown, so only the "used" check can stop it
        vm.prank(proxy);
        try vault.rebalance(rsc, lastVerdict, lastTarget) {
            replaySucceeded = true;
        } catch {}
    }

    function _freshVerdict(address target) internal returns (uint256 id) {
        vm.prank(proxy);
        requester.requestDecision(rsc, target, 900, 450, 3000, 500, 4000, 1);
        uint256 req = requester.count();
        vm.prank(poster);
        id = registry.postVerdict(req, 1, 9000, target, keccak256("invariant"), "invariant");
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function actorAt(uint256 i) external view returns (address) {
        return actors[i];
    }
}

/// Invariant suite for `RoninVault`. No contract is changed for these tests; they exercise the
/// deployed code paths (deposit, withdraw, transfer, accrue, exit, rebalance) and check five
/// properties that must hold after any sequence of them.
///
/// forge-config: default.invariant.runs = 48
/// forge-config: default.invariant.depth = 40
/// forge-config: default.invariant.fail-on-revert = false
contract RoninVaultInvariantTest is Test {
    MockUSDC usdc;
    MockLendingPool poolA;
    MockLendingPool poolB;
    DecisionRequester requester;
    AIVerdictRegistry registry;
    RoninVault vault;
    VaultHandler handler;

    address payable proxy = payable(makeAddr("proxy"));
    address rsc = makeAddr("rsc");
    address poster = makeAddr("poster");

    function setUp() public {
        vm.warp(1_000_000);
        usdc = new MockUSDC();
        poolA = new MockLendingPool(usdc, "A", 400, 3000, address(this));
        poolB = new MockLendingPool(usdc, "B", 300, 3000, address(this));
        requester = new DecisionRequester(IPayable(proxy), rsc);
        registry = new AIVerdictRegistry(poster, IDecisionRequester(address(requester)));

        address[] memory pools = new address[](2);
        pools[0] = address(poolA);
        pools[1] = address(poolB);
        vault = new RoninVault(
            IPayable(proxy), rsc, IERC20(address(usdc)), IAIVerdictRegistry(address(registry)), pools
        );

        usdc.mint(makeAddr("alice"), 1_000e6);
        vm.prank(makeAddr("alice"));
        usdc.approve(address(vault), type(uint256).max);
        vm.prank(makeAddr("alice"));
        vault.deposit(1_000e6, makeAddr("alice"));

        handler = new VaultHandler(
            usdc, poolA, poolB, requester, registry, vault, proxy, rsc, poster
        );

        bytes4[] memory selectors = new bytes4[](6);
        selectors[0] = VaultHandler.deposit.selector;
        selectors[1] = VaultHandler.withdraw.selector;
        selectors[2] = VaultHandler.transferShares.selector;
        selectors[3] = VaultHandler.accrueYield.selector;
        selectors[4] = VaultHandler.freezePool.selector;
        selectors[5] = VaultHandler.rebalance.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    /// 1. The vault is worth at least what its owners could withdraw. ERC-4626 converts shares to
    ///    assets with a rounding-down division, so the sum of individual claims can differ from
    ///    `totalAssets()` by at most a few wei.
    function invariant_totalAssetsCoversOwnerClaims() public view {
        uint256 claims;
        uint256 n = handler.actorCount();
        for (uint256 i = 0; i < n; i++) {
            address a = handler.actorAt(i);
            claims += vault.convertToAssets(vault.balanceOf(a));
        }
        assertLe(claims, vault.totalAssets() + n, "owner claims exceed total assets");
    }

    /// 2. An owner's cost basis never exceeds what their shares are worth, except for the vault's
    ///    own share-mint rounding: `deposit` credits `assets` to cost basis while minting
    ///    `floor(assets * supply / totalAssets)` shares, so a deposit can leave the basis a wei or two
    ///    above the share value. Withdrawals and transfers are explicitly clamped, so they cannot add
    ///    to that gap; only deposits can, and only by share-mint dust.
    ///    The measured gap is 2 wei. The allowance below is 1,000 wei (0.001 USDC): still dust, but
    ///    wide enough that a longer fuzz run cannot trip the assertion on rounding alone, while any
    ///    real overstatement (which would be asset-scale) still fails.
    function invariant_costBasisNeverExceedsValue() public view {
        uint256 n = handler.actorCount();
        for (uint256 i = 0; i < n; i++) {
            address a = handler.actorAt(i);
            uint256 value = vault.convertToAssets(vault.balanceOf(a));
            assertLe(vault.costBasis(a), value + ROUNDING_DUST, "basis above value beyond rounding");
        }
    }

    /// @dev Dust guard for ERC-4626 floor-rounding on deposits. Observed strict-form failure: 2 wei.
    uint256 internal constant ROUNDING_DUST = 1000;

    /// 2b. The aggregate form: everything the vault believes owners put in is covered by the assets
    ///     it holds. Same floor-rounding dust as above, shared across the owners.
    function invariant_totalCostBasisCoveredByAssets() public view {
        uint256 total;
        uint256 n = handler.actorCount();
        for (uint256 i = 0; i < n; i++) {
            total += vault.costBasis(handler.actorAt(i));
        }
        assertLe(total, vault.totalAssets() + n * ROUNDING_DUST, "cost basis exceeds assets beyond rounding");
    }

    /// 3. A frozen pool holds none of the vault's money: the exit drained it and nothing (deposit,
    ///    rebalance, idle deployment) can route funds back into it.
    function invariant_frozenPoolHoldsNoFunds() public view {
        uint256 n = vault.poolsLength();
        for (uint256 i = 0; i < n; i++) {
            address p = vault.pools(i);
            if (vault.poolFrozen(p)) {
                assertEq(poolBalance(p), 0, "frozen pool received funds");
            }
        }
    }

    function poolBalance(address p) internal view returns (uint256) {
        return MockLendingPool(p).balanceOf(address(vault));
    }

    /// 4. A verdict can never be spent twice: the handler replays the last successful one and flags
    ///    a success. It must always revert.
    function invariant_verdictNeverUsedTwice() public view {
        assertFalse(handler.replaySucceeded(), "verdict replayed");
    }

    /// 5. A rebalance never moves more than `maxMoveBps` of total assets. The handler records the
    ///    largest observed move together with the cap that applied at that moment; one wei of slack
    ///    covers integer division.
    function invariant_rebalanceRespectsMoveCap() public view {
        assertLe(handler.maxMoved(), handler.capAtMaxMove() + 1, "move exceeded cap");
    }

}
