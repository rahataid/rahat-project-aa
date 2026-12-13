// SPDX-License-Identifier: LGPL-3.0
pragma solidity 0.8.23;

import {Test} from "forge-std/Test.sol";
import {IAccessManaged} from "@openzeppelin/contracts/access/manager/IAccessManaged.sol";
import {ERC2771Forwarder} from "@openzeppelin/contracts/metatx/ERC2771Forwarder.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {AAProject} from "../src/contracts/AAProject.sol";
import {RahatAccessManager} from "../src/contracts/RahatAccessManager.sol";
import {RahatDonor} from "../src/contracts/RahatDonor.sol";
import {RahatToken} from "../src/contracts/RahatToken.sol";
import {CashToken} from "../src/contracts/CashToken.sol";
import {TriggerManager} from "../src/contracts/TriggerManager.sol";

/// @notice Non-standard ERC20 token returning no bool on transfer/transferFrom (USDT-style)
contract NoReturnERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
    }

    function approve(address spender, uint256 amount) external {
        allowance[msg.sender][spender] = amount;
    }

    function transfer(address to, uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "insufficient");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        require(balanceOf[from] >= amount, "insufficient");
        require(allowance[from][msg.sender] >= amount, "allowance");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

/// @notice ERC20 returning false instead of reverting on failure
contract FalseReturnERC20 {
    mapping(address => uint256) public balanceOf;
    uint256 public totalSupply;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
    }

    function transfer(address, uint256) external pure returns (bool) {
        return false;
    }

    function transferFrom(address, address, uint256) external pure returns (bool) {
        return false;
    }
}

/// @notice Malicious ERC20 attempting reentrancy back into AAProject during transfer
contract ReentrantERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;

    AAProject public targetProject;
    address public attackBen;
    address public attackVendor;
    uint256 public attackAmount;
    bool public attackAttempted;
    bool public attackSucceeded;

    function configureAttack(
        AAProject _project,
        address _ben,
        address _vendor,
        uint256 _amount
    ) external {
        targetProject = _project;
        attackBen = _ben;
        attackVendor = _vendor;
        attackAmount = _amount;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        if (address(targetProject) != address(0) && !attackAttempted) {
            attackAttempted = true;
            try targetProject.transferTokenToVendor(attackBen, attackVendor, attackAmount) {
                attackSucceeded = true;
            } catch {}
        }
        require(balanceOf[msg.sender] >= amount, "insufficient");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "insufficient");
        require(allowance[from][msg.sender] >= amount, "allowance");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Thin harness exposing internal AbstractProject helpers for direct CEI/SafeERC20 verification
contract AAProjectHarness is AAProject {
    constructor(
        string memory _name,
        address _defaultToken,
        address _forwarder,
        address _accessManager,
        address _triggerManager
    ) AAProject(_name, _defaultToken, _forwarder, _accessManager, _triggerManager) {}

    function exposedAcceptToken(address _token, address _from, uint256 _amount) external restricted {
        _acceptToken(_token, _from, _amount);
    }

    function exposedWithdrawToken(address _token, uint256 _amount, address _to) external restricted {
        _withdrawToken(_token, _amount, _to);
    }
}

contract AAProjectTest is Test {
    RahatAccessManager internal accessManager;
    ERC2771Forwarder internal forwarder;
    RahatDonor internal donor;
    TriggerManager internal triggerManager;
    RahatToken internal rahatToken;
    CashToken internal cashToken;
    AAProject internal aaProject;

    address internal admin = makeAddr("admin");
    address internal attacker = makeAddr("attacker");
    address internal triggerOracle1 = makeAddr("triggerOracle1");
    address internal triggerOracle2 = makeAddr("triggerOracle2");
    address internal beneficiary1 = makeAddr("beneficiary1");
    address internal beneficiary2 = makeAddr("beneficiary2");
    address internal vendor1 = makeAddr("vendor1");

    bytes32 internal constant SOURCE_1 = keccak256("FLOOD_SENSOR_1");
    bytes32 internal constant SOURCE_2 = keccak256("RIVER_GAUGE_2");

    function setUp() public {
        vm.startPrank(admin);
        accessManager = new RahatAccessManager(admin);
        forwarder = new ERC2771Forwarder("RahatForwarder");
        triggerManager = new TriggerManager(2);
        donor = new RahatDonor(admin, address(accessManager));

        rahatToken = new RahatToken(
            address(forwarder),
            "Rahat Token",
            "RHT",
            address(donor),
            18
        );
        cashToken = new CashToken(
            "Cash Token",
            "CT",
            18,
            1000,
            address(donor)
        );
        aaProject = new AAProject(
            "AA Flood Response",
            address(rahatToken),
            address(forwarder),
            address(accessManager),
            address(triggerManager)
        );

        accessManager.grantRole(0, address(donor), 0);
        donor.registerProject(address(aaProject), true);

        triggerManager.updateTriggerSource(
            SOURCE_1,
            "DHM Flood Station",
            "Koshi threshold",
            triggerOracle1
        );
        triggerManager.updateTriggerSource(
            SOURCE_2,
            "Glofas Forecast",
            "Lead time 3d",
            triggerOracle2
        );
        vm.stopPrank();
    }

    function test_EndToEndAAFlowAndAccounting() public {
        vm.prank(triggerOracle1);
        triggerManager.trigger(SOURCE_1);
        assertFalse(triggerManager.hasTriggered());

        vm.prank(triggerOracle2);
        triggerManager.trigger(SOURCE_2);
        assertTrue(triggerManager.hasTriggered());
        assertEq(triggerManager.getTriggerCount(), 2);

        vm.startPrank(admin);
        donor.mintTokens(
            address(rahatToken),
            address(aaProject),
            address(cashToken),
            vendor1,
            1000
        );
        assertEq(rahatToken.balanceOf(address(aaProject)), 1000);

        aaProject.assignTokenToBeneficiary(beneficiary1, 400);
        aaProject.assignTokenToBeneficiary(beneficiary2, 600);
        assertEq(aaProject.totalClaimsAssigned(), 1000);

        // Partial vendor transfer must decrement both benTokens and totalAmountAssigned
        aaProject.transferTokenToVendor(beneficiary1, vendor1, 150);
        assertEq(rahatToken.balanceOf(vendor1), 150);
        assertEq(aaProject.benTokens(beneficiary1), 250);
        assertEq(aaProject.totalClaimsAssigned(), 850);

        // Swap default token for cashToken via transferTokenToVendorForCashToken
        vm.stopPrank();
        vm.prank(vendor1);
        cashToken.approve(address(aaProject), 200);

        vm.startPrank(admin);
        aaProject.transferTokenToVendorForCashToken(
            beneficiary2,
            vendor1,
            address(cashToken),
            200
        );
        assertEq(rahatToken.balanceOf(vendor1), 350);
        assertEq(cashToken.balanceOf(beneficiary2), 200);
        assertEq(aaProject.benCashTokens(beneficiary2), 200);
        assertEq(aaProject.benTokens(beneficiary2), 400);
        assertEq(aaProject.totalClaimsAssigned(), 650);

        // Claim remaining tokens via assignClaims
        aaProject.assignClaims(beneficiary1, 250);
        assertEq(rahatToken.balanceOf(beneficiary1), 250);
        assertEq(aaProject.benTokens(beneficiary1), 0);
        assertEq(aaProject.totalClaimsAssigned(), 400);

        // Removing beneficiary2 clears their remaining allocation so tokens stay assignable
        aaProject.removeBeneficiary(beneficiary2);
        assertFalse(aaProject.isBeneficiary(beneficiary2));
        assertEq(aaProject.benTokens(beneficiary2), 0);
        assertEq(aaProject.totalClaimsAssigned(), 0);
        assertEq(rahatToken.balanceOf(address(aaProject)), 400);

        // Re-assign leftover project funds cleanly
        aaProject.assignTokenToBeneficiary(beneficiary1, 400);
        assertEq(aaProject.totalClaimsAssigned(), 400);
        vm.stopPrank();
    }

    function test_RevertUnauthorizedAAProjectCalls() public {
        vm.startPrank(admin);
        donor.mintTokens(
            address(rahatToken),
            address(aaProject),
            address(cashToken),
            vendor1,
            500
        );
        aaProject.assignTokenToBeneficiary(beneficiary1, 100);
        vm.stopPrank();

        vm.startPrank(attacker);
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessManaged.AccessManagedUnauthorized.selector,
                attacker
            )
        );
        aaProject.increaseTokenBudget(address(rahatToken), 100);

        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessManaged.AccessManagedUnauthorized.selector,
                attacker
            )
        );
        aaProject.addBeneficiary(attacker);

        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessManaged.AccessManagedUnauthorized.selector,
                attacker
            )
        );
        aaProject.removeBeneficiary(beneficiary1);

        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessManaged.AccessManagedUnauthorized.selector,
                attacker
            )
        );
        aaProject.assignClaims(beneficiary1, 50);

        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessManaged.AccessManagedUnauthorized.selector,
                attacker
            )
        );
        aaProject.transferTokenToVendor(beneficiary1, attacker, 50);

        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessManaged.AccessManagedUnauthorized.selector,
                attacker
            )
        );
        aaProject.transferTokenToVendorForCashToken(
            beneficiary1,
            attacker,
            address(cashToken),
            50
        );
        vm.stopPrank();
    }

    function test_RevertUnauthorizedDonorAndTokenCalls() public {
        vm.startPrank(attacker);
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessManaged.AccessManagedUnauthorized.selector,
                attacker
            )
        );
        donor.mintToken(address(rahatToken), 1000);

        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessManaged.AccessManagedUnauthorized.selector,
                attacker
            )
        );
        donor.mintTokens(
            address(rahatToken),
            attacker,
            address(cashToken),
            attacker,
            1000
        );

        vm.expectRevert("Only owner can execute this transaction");
        rahatToken.updateTokenParams("EUR", 99, "Hijacked");

        vm.expectRevert("Only owner can execute this transaction");
        rahatToken.updateDescription("Hijacked");
        vm.stopPrank();

        vm.startPrank(address(donor));
        rahatToken.updateTokenParams("NPR", 1, "Updated by owner");
        assertEq(rahatToken.price(), 1);
        rahatToken.updateDescription("AA Relief Token");
        assertEq(rahatToken.description(), "AA Relief Token");
        vm.stopPrank();
    }

    function test_TriggerManagerSenderAndReplayProtection() public {
        vm.prank(attacker);
        vm.expectRevert("Unauthorized trigger source");
        triggerManager.trigger(SOURCE_1);

        vm.prank(admin);
        vm.expectRevert("Invalid trigger address");
        triggerManager.updateTriggerSource(
            keccak256("ZERO_SRC"),
            "Zero",
            "Bad",
            address(0)
        );

        vm.startPrank(triggerOracle1);
        triggerManager.trigger(SOURCE_1);
        vm.expectRevert("Source already triggered");
        triggerManager.trigger(SOURCE_1);
        vm.stopPrank();
    }

    function test_SafeERC20SupportsNoReturnAndRevertsOnFalseReturn() public {
        NoReturnERC20 noReturnToken = new NoReturnERC20();
        FalseReturnERC20 falseToken = new FalseReturnERC20();

        vm.startPrank(admin);
        AAProjectHarness harness = new AAProjectHarness(
            "Harness",
            address(noReturnToken),
            address(forwarder),
            address(accessManager),
            address(triggerManager)
        );

        noReturnToken.mint(address(harness), 500);
        harness.assignTokenToBeneficiary(beneficiary1, 300);
        harness.transferTokenToVendor(beneficiary1, vendor1, 100);
        assertEq(noReturnToken.balanceOf(vendor1), 100);
        assertEq(harness.benTokens(beneficiary1), 200);

        noReturnToken.mint(admin, 200);
        noReturnToken.approve(address(harness), 200);
        harness.exposedAcceptToken(address(noReturnToken), admin, 200);
        assertEq(harness.tokenBudget(address(noReturnToken)), 200);
        harness.exposedWithdrawToken(address(noReturnToken), 50, vendor1);
        assertEq(harness.tokenBudget(address(noReturnToken)), 150);
        assertEq(noReturnToken.balanceOf(vendor1), 150);

        AAProjectHarness falseHarness = new AAProjectHarness(
            "FalseHarness",
            address(falseToken),
            address(forwarder),
            address(accessManager),
            address(triggerManager)
        );
        falseToken.mint(address(falseHarness), 100);
        falseHarness.assignTokenToBeneficiary(beneficiary1, 100);
        vm.expectRevert();
        falseHarness.transferTokenToVendor(beneficiary1, vendor1, 50);
        vm.stopPrank();
    }

    function test_ReentrancyBlockedByCEI() public {
        ReentrantERC20 malToken = new ReentrantERC20();

        vm.startPrank(admin);
        AAProject malProject = new AAProject(
            "MalTest",
            address(malToken),
            address(forwarder),
            address(accessManager),
            address(triggerManager)
        );
        malToken.mint(address(malProject), 200);
        malProject.assignTokenToBeneficiary(beneficiary1, 100);
        malToken.configureAttack(malProject, beneficiary1, attacker, 100);

        // Single legitimate transfer happens; reentrant transfer inside token callback is rejected
        malProject.transferTokenToVendor(beneficiary1, vendor1, 100);
        assertTrue(malToken.attackAttempted());
        assertFalse(malToken.attackSucceeded());
        assertEq(malProject.benTokens(beneficiary1), 0);
        assertEq(malProject.totalClaimsAssigned(), 0);
        assertEq(malToken.balanceOf(vendor1), 100);
        assertEq(malToken.balanceOf(attacker), 0);
        vm.stopPrank();
    }

    function testFuzz_AssignTransferAndRemoveAccounting(
        uint96 assign1,
        uint96 assign2,
        uint96 vendorAmt
    ) public {
        vm.assume(assign1 > 0 && assign2 > 0);
        vm.assume(vendorAmt > 0 && vendorAmt <= assign1);
        uint256 totalMint = uint256(assign1) + uint256(assign2);

        vm.startPrank(admin);
        donor.mintTokens(
            address(rahatToken),
            address(aaProject),
            address(cashToken),
            vendor1,
            totalMint
        );

        aaProject.assignTokenToBeneficiary(beneficiary1, assign1);
        aaProject.assignTokenToBeneficiary(beneficiary2, assign2);
        assertEq(aaProject.totalClaimsAssigned(), totalMint);

        aaProject.transferTokenToVendor(beneficiary1, vendor1, vendorAmt);
        assertEq(aaProject.benTokens(beneficiary1), uint256(assign1) - uint256(vendorAmt));
        assertEq(aaProject.totalClaimsAssigned(), totalMint - uint256(vendorAmt));

        aaProject.removeBeneficiary(beneficiary2);
        assertEq(aaProject.benTokens(beneficiary2), 0);
        assertEq(aaProject.totalClaimsAssigned(), aaProject.benTokens(beneficiary1));
        vm.stopPrank();
    }

    function testFuzz_TriggerReplayAndAuth(address caller, bytes32 srcId) public {
        vm.assume(
            caller != address(0) &&
            caller != triggerOracle1 &&
            srcId != bytes32(0) &&
            srcId != SOURCE_1 &&
            srcId != SOURCE_2
        );

        vm.prank(caller);
        vm.expectRevert("Unauthorized trigger source");
        triggerManager.trigger(SOURCE_1);

        vm.prank(admin);
        triggerManager.updateTriggerSource(srcId, "Fuzz", "Spec", caller);

        vm.startPrank(caller);
        triggerManager.trigger(srcId);
        assertTrue(triggerManager.sourceTriggered(srcId));
        vm.expectRevert("Source already triggered");
        triggerManager.trigger(srcId);
        vm.stopPrank();
    }
}
